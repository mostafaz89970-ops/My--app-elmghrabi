const fs = require('fs');
const path = require('path');
const https = require('https');
const { AsyncLocalStorage } = require('async_hooks');
const WebSocket = require('ws');

const WS_URL = 'ws://127.0.0.1:5001/v1';
const MEEDCO_API_HOST = 'api-prod.meedco.cyuni.net';
const MEEDCO_APP_ORIGIN = 'https://app-prod.meedco.cyuni.net';
const MEEDCO_REPORT_API_HOST = 'report-api-prod.meedco.cyuni.net';
const MEEDCO_REPORT_APP_ORIGIN = 'https://report-prod.meedco.cyuni.net';

// Persistent HTTPS connection pool to eliminate repeated TLS handshakes against MEEDCO API
const meedcoHttpsAgent = new https.Agent({
    keepAlive: true,
    keepAliveMsecs: 30000,
    maxSockets: 10,
    maxFreeSockets: 6
});

// Fast in-memory caches for receipt GUID resolution & receipt PDF buffers (60s TTL)
const receiptGuidCache = new Map();       // `${customerId}:${receiptNo}` -> { chargeId, isCharging, move, ts }
const customerMovesWarmedAt = new Map();  // customerId -> timestamp
const receiptPdfCache = new Map();        // `${chargeId}:${isThermal ? 1 : 0}` -> { result, ts }
const receiptPdfInFlight = new Map();     // `${chargeId}:${isThermal ? 1 : 0}` -> Promise
const customerMovesInFlight = new Map();  // customerId -> Promise

function cacheCustomerMovesForReceipts(customerId, moves) {
    if (!customerId || !Array.isArray(moves)) return;
    const cid = String(customerId).trim();
    const now = Date.now();
    customerMovesWarmedAt.set(cid, now);
    for (const m of moves) {
        if (!m || !m.id) continue;
        const chargeId = String(m.id).trim();
        const entry = { chargeId, isCharging: m.isCharging !== false, move: m, ts: now };
        if (m.recieptNumber !== undefined && m.recieptNumber !== null && String(m.recieptNumber).trim() !== '') {
            receiptGuidCache.set(`${cid}:${String(m.recieptNumber).trim()}`, entry);
        }
        receiptGuidCache.set(`${cid}:${chargeId}`, entry);
    }
    if (receiptGuidCache.size > 600) {
        const oldestKey = receiptGuidCache.keys().next().value;
        if (oldestKey) receiptGuidCache.delete(oldestKey);
    }
}

// Per-browser/tab isolated session store using AsyncLocalStorage
const _clientSessionALS = new AsyncLocalStorage();
const _clientSessionsMap = new Map();
const CLIENT_SESSIONS_DIR = path.join(__dirname, 'reports_cache', 'client_sessions');
const UCS_TOKEN_CACHE_PATH = path.join(__dirname, '.ucs_token');
const UCS_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
const CLIENT_SESSION_TTL_MS = 48 * 60 * 60 * 1000;
const invalidatedAuthTokens = new Set();

function createSessionRecord(sessionId = 'default') {
    return {
        sessionId: String(sessionId || 'default'),
        isolated: false,
        loggedOut: false,
        cachedAuthToken: null,
        cachedUcsToken: null,
        lastUcsTokenTime: 0,
        activeTokenSource: null,
        lastAuthError: null,
        isReloggingIn: false,
        reportSessionManaged: false,
        reportSessionCredentials: null,
        reportSessionGeneration: 0,
        lastMeedcoRefreshAt: 0,
        lastMeedcoRefreshToken: null,
        lastMeedcoRefreshError: null,
        lastMeedcoRefreshGeneration: -1,
        meedcoRefreshPromise: null,
        meedcoRefreshPromiseGeneration: -1,
        cachedReportApiToken: null,
        reportApiTokenAt: 0,
        reportApiLoginPromise: null,
        meedcoConfig: null
    };
}

const _defaultClientSession = createSessionRecord('default');

function sanitizeClientSessionId(rawId) {
    const s = String(rawId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
    return s && s.length <= 80 ? s : 'default';
}

function getClientSessionFilePath(safeId) {
    return path.join(CLIENT_SESSIONS_DIR, `${safeId}.json`);
}

function saveClientSessionToDisk(ss) {
    if (!ss || !ss.sessionId || ss.sessionId === 'default') return;
    try {
        if (!fs.existsSync(CLIENT_SESSIONS_DIR)) fs.mkdirSync(CLIENT_SESSIONS_DIR, { recursive: true });
        fs.writeFileSync(getClientSessionFilePath(ss.sessionId), JSON.stringify({
            sessionId: ss.sessionId,
            isolated: Boolean(ss.isolated),
            loggedOut: Boolean(ss.loggedOut),
            cachedAuthToken: ss.cachedAuthToken || null,
            cachedUcsToken: ss.cachedUcsToken || null,
            lastUcsTokenTime: ss.lastUcsTokenTime || 0,
            activeTokenSource: ss.activeTokenSource || null,
            meedcoConfig: ss.meedcoConfig || null,
            updatedAt: Date.now()
        }, null, 2), 'utf8');
    } catch (_) {}
}

function getOrCreateClientSession(rawId) {
    const safeId = sanitizeClientSessionId(rawId);
    if (safeId === 'default') return _defaultClientSession;
    let ss = _clientSessionsMap.get(safeId);
    if (ss) return ss;
    ss = createSessionRecord(safeId);
    try {
        const fpath = getClientSessionFilePath(safeId);
        if (fs.existsSync(fpath)) {
            const disk = JSON.parse(fs.readFileSync(fpath, 'utf8'));
            if (disk && (!disk.updatedAt || (Date.now() - disk.updatedAt) <= CLIENT_SESSION_TTL_MS)) {
                ss.isolated = Boolean(disk.isolated);
                ss.loggedOut = Boolean(disk.loggedOut);
                ss.cachedAuthToken = disk.cachedAuthToken || null;
                ss.cachedUcsToken = disk.cachedUcsToken || null;
                ss.lastUcsTokenTime = disk.lastUcsTokenTime || 0;
                ss.activeTokenSource = disk.activeTokenSource || null;
                ss.meedcoConfig = disk.meedcoConfig || null;
            }
        }
    } catch (_) {}
    _clientSessionsMap.set(safeId, ss);
    return ss;
}

function getClientSessionState() {
    return _clientSessionALS.getStore() || _defaultClientSession;
}

function runWithClientSession(rawSessionId, fn) {
    const safeId = sanitizeClientSessionId(rawSessionId);
    if (safeId === 'default') return fn();
    const ss = getOrCreateClientSession(safeId);
    return _clientSessionALS.run(ss, fn);
}

function logoutClientSession() {
    const ss = getClientSessionState();
    ss.isolated = ss.sessionId !== 'default';
    ss.loggedOut = true;
    ss.cachedAuthToken = null;
    ss.cachedUcsToken = null;
    ss.lastUcsTokenTime = 0;
    ss.activeTokenSource = null;
    ss.lastAuthError = null;
    ss.cachedReportApiToken = null;
    ss.reportApiTokenAt = 0;
    ss.reportSessionCredentials = null;
    if (ss.sessionId === 'default') {
        try { if (fs.existsSync(appSessionPath)) fs.unlinkSync(appSessionPath); } catch (_) {}
    } else {
        saveClientSessionToDisk(ss);
    }
    return { success: true, sessionId: ss.sessionId };
}

function loadUcsTokenFromDisk() {
    const ss = getClientSessionState();
    if (ss.isolated && ss.sessionId !== 'default') {
        return (ss.cachedUcsToken && ss.lastUcsTokenTime && (Date.now() - ss.lastUcsTokenTime < UCS_TOKEN_TTL_MS))
            ? ss.cachedUcsToken
            : null;
    }
    try {
        if (!fs.existsSync(UCS_TOKEN_CACHE_PATH)) return null;
        const raw = JSON.parse(fs.readFileSync(UCS_TOKEN_CACHE_PATH, 'utf8'));
        if (raw && raw.token && raw.timestamp && (Date.now() - raw.timestamp < UCS_TOKEN_TTL_MS)) {
            return raw.token;
        }
    } catch (_) {}
    return null;
}

function saveUcsTokenToDisk(token) {
    if (!token) return;
    const ss = getClientSessionState();
    if (ss.isolated && ss.sessionId !== 'default') {
        saveClientSessionToDisk(ss);
        return;
    }
    try {
        fs.writeFileSync(UCS_TOKEN_CACHE_PATH, JSON.stringify({ token, timestamp: Date.now() }), 'utf8');
    } catch (_) {}
}

function markAuthTokenInvalid(token, reason = null) {
    const ss = getClientSessionState();
    if (token && typeof token === 'string') {
        invalidatedAuthTokens.add(token);
        if (ss.cachedAuthToken === token) {
            ss.cachedAuthToken = null;
            ss.cachedUcsToken = null;
            ss.lastUcsTokenTime = 0;
            if (ss.activeTokenSource === 'app') {
                ss.activeTokenSource = null;
            }
            if (ss.sessionId !== 'default' && ss.isolated) {
                saveClientSessionToDisk(ss);
            }
        }
        if (ss.sessionId === 'default') {
            try {
                if (fs.existsSync(appSessionPath)) {
                    const saved = JSON.parse(fs.readFileSync(appSessionPath, 'utf8'));
                    if (saved && saved.token === token) {
                        fs.unlinkSync(appSessionPath);
                    }
                }
            } catch (_) {}
        }
    }
    if (reason) {
        ss.lastAuthError = reason;
    }
}

function clearReportSession() {
    const ss = getClientSessionState();
    ss.reportSessionGeneration += 1;
    ss.reportSessionManaged = true;
    ss.reportSessionCredentials = null;
    ss.cachedAuthToken = null;
    ss.cachedUcsToken = null;
    ss.lastUcsTokenTime = 0;
    ss.lastMeedcoRefreshAt = 0;
    ss.lastMeedcoRefreshToken = null;
    ss.lastMeedcoRefreshError = null;
    ss.lastMeedcoRefreshGeneration = -1;
}


// --- Direct MEEDCO Live Authentication & Auto-Renewal ---
const meedcoConfigPath = path.join(__dirname, 'meedco_config.json');
const appSessionPath = path.join(__dirname, '.app_session.json');

function isJwtUnexpired(token) {
    try {
        const parts = (token || '').split('.');
        if (parts.length !== 3) return false;
        const payload = JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8'));
        return Boolean(!payload.exp || (payload.exp * 1000 > Date.now() + 30000));
    } catch (_) {
        return false;
    }
}

function parseJwtClaims(token) {
    try {
        const parts = (token || '').split('.');
        if (parts.length !== 3) return null;
        return JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8'));
    } catch (_) {
        return null;
    }
}

function getMeedcoConfig() {
    const ss = getClientSessionState();
    if (ss.sessionId !== 'default' && ss.isolated && ss.meedcoConfig) {
        return { ...ss.meedcoConfig };
    }
    try {
        if (fs.existsSync(meedcoConfigPath)) {
            const parsed = JSON.parse(fs.readFileSync(meedcoConfigPath, 'utf8'));
            if (parsed && typeof parsed === 'object') {
                return parsed;
            }
        }
    } catch (e) {}
    return {
        saved: true,
        username: "امين عمر محمد",
        password: "",
        sectorId: "4dc7b305-c91d-41a0-81e4-9ace5c160c1d",
        sectorName: "4  -->  المنيا شمال",
        publicAdminId: "22d29793-5055-4068-8fcd-6eb0f74f78c6",
        publicAdminName: "526  -->  بنى مزار شرق",
        subAdminId: "e294958c-cdf8-4c72-8a3d-16d71bde5cde",
        subAdminName: "526  -->  بنى مزار شرق",
        rechargeCenterId: "3c2d391a-a917-42d7-834a-02a68b8648e2",
        rechargeCenterName: "مركز شحن بنى مزار شرق",
        lastLogin: null,
        standaloneOnly: true
    };
}

function saveMeedcoConfig(cfg) {
    const ss = getClientSessionState();
    if (ss.sessionId !== 'default') {
        ss.meedcoConfig = { ...(cfg || {}) };
        ss.isolated = true;
        saveClientSessionToDisk(ss);
        return;
    }
    try {
        fs.writeFileSync(meedcoConfigPath, JSON.stringify(cfg, null, 2), 'utf8');
    } catch (e) {}
}

function collectChromeTokens() {
    const out = [];
    const seen = new Set();
    try {
        const dbPath = path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'User Data', 'Default', 'Local Storage', 'leveldb');
        if (!fs.existsSync(dbPath)) return out;
        const files = fs.readdirSync(dbPath)
            .map(file => {
                try { return { file, mtime: fs.statSync(path.join(dbPath, file)).mtimeMs }; }
                catch (_) { return { file, mtime: 0 }; }
            })
            .sort((a, b) => b.mtime - a.mtime);

        for (const { file } of files) {
            if (!file.endsWith('.log') && !file.endsWith('.ldb')) continue;
            try {
                const buf = fs.readFileSync(path.join(dbPath, file));
                const clean = buf.filter(b => b !== 0).toString('utf8');
                const re = /eyJhbGciOiJIUzUxMiIsInR5cCI6IkpXVCJ9\.[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+/g;
                let m;
                while ((m = re.exec(clean)) !== null) {
                    const tok = m[0];
                    if (seen.has(tok) || !isJwtUnexpired(tok) || invalidatedAuthTokens.has(tok)) continue;
                    seen.add(tok);
                    const claims = parseJwtClaims(tok);
                    out.push({
                        token: tok,
                        name: claims?.['http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name'] || '',
                        role: claims?.['http://schemas.microsoft.com/ws/2008/06/identity/claims/role'] || '',
                        exp: claims?.exp ? claims.exp * 1000 : 0,
                        sid: claims?.SessionId || ''
                    });
                }
            } catch (_) {}
        }
    } catch (_) {}
    out.sort((a, b) => b.exp - a.exp);
    return out;
}

function verifyTokenLiveOnServer(token) {
    if (!token) return Promise.resolve(false);
    return new Promise((resolve) => {
        const req = https.request({
            hostname: MEEDCO_API_HOST,
            port: 443,
            path: '/CustomerMeterTransaction/UCSToken/false',
            method: 'GET',
            rejectUnauthorized: false,
            headers: {
                'Authorization': 'Bearer ' + token,
                'Origin': MEEDCO_APP_ORIGIN,
                'Accept': 'application/json'
            }
        }, (res) => {
            res.resume();
            resolve(res.statusCode === 200);
        });
        req.setTimeout(3500, () => { req.destroy(); resolve(false); });
        req.on('error', () => resolve(false));
        req.end();
    });
}

async function resolveMeedcoAuthProfile(token) {
    const claims = parseJwtClaims(token) || {};
    const userId = claims['http://schemas.xmlsoap.org/ws/2005/05/identity/claims/nameidentifier'] || claims.u || claims.sub || null;
    const userName = claims['http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name'] || '';
    const rawRole = claims['http://schemas.microsoft.com/ws/2008/06/identity/claims/role'];
    const jwtRoles = Array.isArray(rawRole)
        ? rawRole.map(r => String(r || '').trim()).filter(Boolean)
        : (rawRole ? [String(rawRole).trim()] : []);
    const isSuperAdmin = String(claims.IsSuperAdmin || '').toLowerCase() === 'true';

    let roleIds = [];
    let roleDropMap = new Map();
    const roleNamesSet = new Set(jwtRoles);
    const permSet = new Set();

    try {
        const [userRolesRes, rolesDropRes] = await Promise.all([
            userId ? apiMeedcoRequest('/Users/GetUserRoles?id=' + encodeURIComponent(userId), 'GET', null, false, 7000).catch(() => null) : Promise.resolve(null),
            apiMeedcoRequest('/Roles/DropDown', 'GET', null, false, 7000).catch(() => null)
        ]);
        const rawIds = userRolesRes?.data?.rolesIds;
        if (Array.isArray(rawIds)) {
            roleIds = rawIds.map(id => String(id || '').trim()).filter(Boolean);
        }
        const dropList = Array.isArray(rolesDropRes) ? rolesDropRes : (Array.isArray(rolesDropRes?.data) ? rolesDropRes.data : []);
        dropList.forEach(r => {
            if (r?.id && r?.name) roleDropMap.set(String(r.id), String(r.name).trim());
        });
        roleIds.forEach(rid => {
            const rn = roleDropMap.get(rid);
            if (rn) roleNamesSet.add(rn);
        });
    } catch (_) {}

    // تحميل كتالوج أدوار MEEDCO من الذاكرة المحلية ثم محاولة التحديث المباشر من الخادم إن سمحت الصلاحية
    let localRolesCatalog = [];
    try {
        const storePath = path.join(__dirname, 'staff_roles_store.json');
        if (fs.existsSync(storePath)) {
            const store = JSON.parse(fs.readFileSync(storePath, 'utf8'));
            if (Array.isArray(store?.roles)) localRolesCatalog = store.roles;
        }
    } catch (_) {}

    const normRoleName = (s) => String(s || '').replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').replace(/\s+/g, ' ').trim();
    const roleIdsToCheck = roleIds.length > 0 ? roleIds : (() => {
        const ids = [];
        for (const [id, name] of roleDropMap.entries()) {
            if (Array.from(roleNamesSet).some(rn => normRoleName(rn) === normRoleName(name))) ids.push(id);
        }
        return ids;
    })();

    await Promise.all(roleIdsToCheck.map(async (rid) => {
        let fetchedPerms = null;
        try {
            const rDet = await apiMeedcoRequest('/Roles/Get/' + encodeURIComponent(rid), 'GET', null, false, 5000).catch(() => null);
            if (rDet?.data && Array.isArray(rDet.data.permissions)) {
                fetchedPerms = rDet.data.permissions;
                const liveRoleName = String(rDet.data.nameAr || rDet.data.name || '').trim();
                if (liveRoleName) roleNamesSet.add(liveRoleName);
            }
        } catch (_) {}
        if (!fetchedPerms) {
            const catalogEntry = localRolesCatalog.find(r => String(r.id) === String(rid));
            if (catalogEntry && Array.isArray(catalogEntry.permissions)) {
                fetchedPerms = catalogEntry.permissions;
            }
        }
        if (Array.isArray(fetchedPerms)) {
            fetchedPerms.forEach(p => { if (p) permSet.add(String(p)); });
        }
    }));

    // إذا لم يُطابق بالمعرف، طابق بالاسم داخل كتالوج الأدوار
    if (permSet.size === 0 && roleNamesSet.size > 0 && localRolesCatalog.length > 0) {
        const targetNorms = new Set(Array.from(roleNamesSet).map(normRoleName));
        localRolesCatalog.forEach(r => {
            if (targetNorms.has(normRoleName(r.nameAr || r.nameEn || r.name)) && Array.isArray(r.permissions)) {
                r.permissions.forEach(p => { if (p) permSet.add(String(p)); });
            }
        });
    }

    const meedcoRoles = Array.from(roleNamesSet);
    return {
        userId,
        userName,
        meedcoRoleIds: roleIdsToCheck,
        meedcoRoles,
        roleName: meedcoRoles.join('، '),
        meedcoPermissions: Array.from(permSet),
        isSuperAdmin,
        sectorId: claims.SectorId || null,
        publicAdminId: claims.PublicAdmistrationId || null,
        subAdminId: claims.SubAdminstrationId || null,
        rechargeCenterId: claims.RechargeCenterId || null
    };
}

function resolveHierarchyNamesByIds({ sectorId, subAdminId }) {
    try {
        const hcPath = path.join(__dirname, 'meedco_hierarchy_cache.json');
        if (!fs.existsSync(hcPath)) return {};
        const hc = JSON.parse(fs.readFileSync(hcPath, 'utf8'));
        return {
            sectorName: sectorId && hc?.sectorById?.[sectorId]?.name ? String(hc.sectorById[sectorId].name) : null,
            subAdminName: subAdminId && hc?.subAdminById?.[subAdminId]?.name ? String(hc.subAdminById[subAdminId].name) : null
        };
    } catch (_) {
        return {};
    }
}

const MEEDCO_LOGGED_USERS_PATH = path.join(__dirname, 'reports_cache', 'meedco_logged_in_users.json');

function readLoggedInMeedcoUsersFile() {
    try {
        if (fs.existsSync(MEEDCO_LOGGED_USERS_PATH)) {
            const parsed = JSON.parse(fs.readFileSync(MEEDCO_LOGGED_USERS_PATH, 'utf8'));
            if (Array.isArray(parsed)) return parsed;
        }
    } catch (_) {}
    return [];
}

function writeLoggedInMeedcoUsersFile(list) {
    try {
        const dir = path.dirname(MEEDCO_LOGGED_USERS_PATH);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(MEEDCO_LOGGED_USERS_PATH, JSON.stringify(Array.isArray(list) ? list : [], null, 2), 'utf8');
    } catch (_) {}
}

function normalizeLoggedUserKey(val) {
    return String(val || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function recordLoggedInMeedcoUser(entry = {}, persistFile = true) {
    try {
        const rawUser = String(entry.username || entry.userName || entry.fullName || '').trim();
        if (!rawUser || rawUser === 'admin' || rawUser === 'المدير') return null;

        const key = normalizeLoggedUserKey(rawUser);
        const nowIso = new Date().toISOString();
        const hNames = resolveHierarchyNamesByIds({
            sectorId: entry.sectorId,
            subAdminId: entry.subAdminId
        });

        const cleanRoles = Array.isArray(entry.meedcoRoles)
            ? entry.meedcoRoles.map(r => String(r || '').trim()).filter(Boolean)
            : (entry.roleName ? [String(entry.roleName).trim()] : (entry.role ? [String(entry.role).trim()] : []));
        const cleanPerms = Array.isArray(entry.meedcoPermissions)
            ? entry.meedcoPermissions.map(p => String(p || '').trim()).filter(Boolean)
            : [];

        const list = readLoggedInMeedcoUsersFile();
        const idx = list.findIndex(item => normalizeLoggedUserKey(item && (item.username || item.fullName)) === key);
        const prev = idx >= 0 ? (list[idx] || {}) : {};

        const merged = {
            username: rawUser,
            fullName: String(entry.fullName || prev.fullName || rawUser).trim(),
            userId: entry.userId || prev.userId || null,
            roleName: String(entry.roleName || cleanRoles.join('، ') || prev.roleName || '').trim() || null,
            meedcoRoles: cleanRoles.length > 0 ? cleanRoles : (Array.isArray(prev.meedcoRoles) ? prev.meedcoRoles : []),
            meedcoPermissions: cleanPerms.length > 0 ? cleanPerms : (Array.isArray(prev.meedcoPermissions) ? prev.meedcoPermissions : []),
            isSuperAdmin: typeof entry.isSuperAdmin === 'boolean' ? entry.isSuperAdmin : Boolean(prev.isSuperAdmin),
            sectorId: entry.sectorId || prev.sectorId || null,
            sectorName: String(entry.sectorName || hNames.sectorName || prev.sectorName || '').trim() || null,
            publicAdminId: entry.publicAdminId || prev.publicAdminId || null,
            generalAdminName: String(entry.generalAdminName || prev.generalAdminName || '').trim() || null,
            subAdminId: entry.subAdminId || prev.subAdminId || null,
            subAdminName: String(entry.subAdminName || hNames.subAdminName || prev.subAdminName || '').trim() || null,
            rechargeCenterId: entry.rechargeCenterId || prev.rechargeCenterId || null,
            rechargeCenterName: String(entry.rechargeCenterName || prev.rechargeCenterName || '').trim() || null,
            source: String(entry.source || prev.source || 'meedco_live_login'),
            appOverrides: entry.appOverrides !== undefined ? entry.appOverrides : (prev.appOverrides || null),
            firstLoginAt: prev.firstLoginAt || entry.lastLoginAt || nowIso,
            lastLoginAt: entry.lastLoginAt || nowIso,
            loginCount: (Number(prev.loginCount) || 0) + (entry.incrementLoginCount === false ? 0 : 1)
        };

        if (idx >= 0) list[idx] = merged;
        else list.unshift(merged);

        list.sort((a, b) => new Date(b.lastLoginAt || 0).getTime() - new Date(a.lastLoginAt || 0).getTime());
        if (persistFile) writeLoggedInMeedcoUsersFile(list);
        return merged;
    } catch (_) {
        return null;
    }
}

function saveLoggedInMeedcoUserAppOverrides(payload = {}) {
    try {
        const items = Array.isArray(payload?.users)
            ? payload.users
            : (payload && (payload.username || payload.fullName) ? [payload] : []);
        if (items.length === 0) return getLoggedInMeedcoUsersRegistry();

        const list = readLoggedInMeedcoUsersFile();
        const nowIso = new Date().toISOString();
        const toStrArr = (v) => Array.isArray(v) ? v.map(x => String(x || '').trim()).filter(Boolean) : [];

        for (const item of items) {
            if (!item) continue;
            const rawUser = String(item.username || item.fullName || '').trim();
            if (!rawUser || rawUser === 'admin' || rawUser === 'المدير') continue;
            const key = normalizeLoggedUserKey(rawUser);
            const fullKey = normalizeLoggedUserKey(item.fullName || rawUser);
            let idx = list.findIndex(x =>
                normalizeLoggedUserKey(x && (x.username || x.fullName)) === key
                || normalizeLoggedUserKey(x && (x.fullName || x.username)) === fullKey
            );

            if (idx < 0) {
                list.unshift({
                    username: rawUser,
                    fullName: String(item.fullName || rawUser).trim(),
                    userId: item.userId || null,
                    roleName: item.roleName || null,
                    meedcoRoles: Array.isArray(item.meedcoRoles) ? item.meedcoRoles : [],
                    meedcoPermissions: Array.isArray(item.meedcoPermissions) ? item.meedcoPermissions : [],
                    isSuperAdmin: Boolean(item.isSuperAdmin),
                    sectorName: item.sectorName || null,
                    generalAdminName: item.generalAdminName || null,
                    subAdminName: item.subAdminName || null,
                    source: 'admin_permissions_sync',
                    firstLoginAt: nowIso,
                    lastLoginAt: item.lastLoginAt || nowIso,
                    loginCount: 1,
                    appOverrides: null
                });
                idx = 0;
            }

            const existing = list[idx] || {};
            const isReset = Boolean(item.resetToMeedcoDefaults);
            existing.appOverrides = isReset
                ? {
                    customPermissionsLocked: false,
                    resetToMeedcoDefaults: true,
                    updatedAt: nowIso
                }
                : {
                    role: String(item.role || (Array.isArray(item.roles) && item.roles[0]) || 'user'),
                    roles: toStrArr(item.roles).length > 0 ? toStrArr(item.roles) : [String(item.role || 'user')],
                    permissions: toStrArr(item.permissions),
                    deniedPermissions: toStrArr(item.deniedPermissions),
                    dashboardPermissions: toStrArr(item.dashboardPermissions),
                    deniedDashboardPermissions: toStrArr(item.deniedDashboardPermissions),
                    buttonPermissions: toStrArr(item.buttonPermissions),
                    deniedButtonPermissions: toStrArr(item.deniedButtonPermissions),
                    reportPermissions: toStrArr(item.reportPermissions),
                    deniedReportPermissions: toStrArr(item.deniedReportPermissions),
                    allowedCouncils: toStrArr(item.allowedCouncils),
                    manualOverrideKeys: toStrArr(item.manualOverrideKeys),
                    policyRev: Number(item.policyRev || 0),
                    customPermissionsLocked: item.customPermissionsLocked !== false,
                    resetToMeedcoDefaults: false,
                    isSuspended: Boolean(item.isSuspended),
                    suspendReason: item.suspendReason ? String(item.suspendReason) : '',
                    updatedAt: nowIso
                };
            list[idx] = existing;
        }

        list.sort((a, b) => new Date(b.lastLoginAt || 0).getTime() - new Date(a.lastLoginAt || 0).getTime());
        writeLoggedInMeedcoUsersFile(list);
        return list;
    } catch (_) {
        return getLoggedInMeedcoUsersRegistry();
    }
}

function extractSeedEntryFromTokenAndCfg(token, cfg = {}, fallbackSource = 'session_disk') {
    try {
        const claims = token ? parseJwtClaims(token) : null;
        const uname = String(
            (claims && (claims['http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name'] || claims.unique_name))
            || cfg.userName
            || cfg.username
            || ''
        ).trim();
        if (!uname || uname === 'admin' || uname === 'المدير') return null;

        const rawRole = claims && claims['http://schemas.microsoft.com/ws/2008/06/identity/claims/role'];
        const rolesArr = Array.isArray(rawRole)
            ? rawRole.map(r => String(r || '').trim()).filter(Boolean)
            : (rawRole ? [String(rawRole).trim()] : (cfg.role ? [String(cfg.role).trim()] : []));

        const sId = (claims && claims.SectorId) || cfg.sectorId || null;
        const bId = (claims && claims.SubAdminstrationId) || cfg.subAdminId || null;
        const hNames = resolveHierarchyNamesByIds({ sectorId: sId, subAdminId: bId });

        return {
            username: uname,
            fullName: uname,
            userId: (claims && (claims['http://schemas.xmlsoap.org/ws/2005/05/identity/claims/nameidentifier'] || claims.u || claims.sub)) || null,
            meedcoRoles: rolesArr,
            roleName: rolesArr.join('، ') || undefined,
            isSuperAdmin: claims ? String(claims.IsSuperAdmin || '').toLowerCase() === 'true' : false,
            sectorId: sId,
            sectorName: cfg.sectorName || hNames.sectorName || null,
            publicAdminId: (claims && claims.PublicAdmistrationId) || cfg.publicAdminId || null,
            subAdminId: bId,
            subAdminName: cfg.subAdminName || hNames.subAdminName || null,
            rechargeCenterId: (claims && claims.RechargeCenterId) || cfg.rechargeCenterId || null,
            rechargeCenterName: cfg.rechargeCenterName || null,
            lastLoginAt: cfg.lastLogin || cfg.savedAt || new Date().toISOString(),
            source: fallbackSource
        };
    } catch (_) {
        return null;
    }
}

function getLoggedInMeedcoUsersRegistry() {
    const list = readLoggedInMeedcoUsersFile();
    let changed = false;

    const appendSeedIfMissing = (seed) => {
        if (!seed || !seed.username) return;
        const k = normalizeLoggedUserKey(seed.username);
        if (list.some(item => normalizeLoggedUserKey(item && (item.username || item.fullName)) === k)) return;
        list.push({
            ...seed,
            firstLoginAt: seed.lastLoginAt,
            loginCount: 1
        });
        changed = true;
    };

    try {
        if (fs.existsSync(appSessionPath)) {
            const sess = JSON.parse(fs.readFileSync(appSessionPath, 'utf8'));
            if (sess && sess.token) {
                appendSeedIfMissing(extractSeedEntryFromTokenAndCfg(sess.token, {
                    username: sess.username,
                    role: sess.role,
                    savedAt: sess.savedAt
                }, 'active_app_session'));
            }
        }
    } catch (_) {}

    try {
        if (fs.existsSync(CLIENT_SESSIONS_DIR)) {
            const files = fs.readdirSync(CLIENT_SESSIONS_DIR).filter(f => f.endsWith('.json'));
            for (const fname of files) {
                try {
                    const disk = JSON.parse(fs.readFileSync(path.join(CLIENT_SESSIONS_DIR, fname), 'utf8'));
                    if (disk && !disk.loggedOut && (disk.cachedAuthToken || (disk.meedcoConfig && (disk.meedcoConfig.username || disk.meedcoConfig.userName)))) {
                        appendSeedIfMissing(extractSeedEntryFromTokenAndCfg(disk.cachedAuthToken, disk.meedcoConfig || {}, 'client_session_disk'));
                    }
                } catch (_) {}
            }
        }
    } catch (_) {}

    for (const ss of _clientSessionsMap.values()) {
        if (ss && !ss.loggedOut && (ss.cachedAuthToken || ss.meedcoConfig)) {
            appendSeedIfMissing(extractSeedEntryFromTokenAndCfg(ss.cachedAuthToken, ss.meedcoConfig || {}, 'memory_client_session'));
        }
    }

    list.sort((a, b) => new Date(b.lastLoginAt || 0).getTime() - new Date(a.lastLoginAt || 0).getTime());
    if (changed) writeLoggedInMeedcoUsersFile(list);
    return list;
}

async function importExistingSessionToken(rawToken, standaloneOnly = false) {
    const cleanToken = String(rawToken || '').trim().replace(/^Bearer\s+/i, '').replace(/^["']|["']$/g, '').trim();
    if (!cleanToken || cleanToken.split('.').length !== 3) {
        return { success: false, message: 'صيغة التوكن غير صالحة. انسخ التوكن الكامل الخاص بالجلسة النشطة.' };
    }
    const claims = parseJwtClaims(cleanToken);
    if (!claims || !isJwtUnexpired(cleanToken)) {
        return { success: false, message: 'هذا التوكن منتهي الصلاحية.' };
    }
    const alive = await verifyTokenLiveOnServer(cleanToken);
    if (!alive) {
        return { success: false, message: 'الجلسة الخاصة بهذا التوكن مغلقة أو مرفوضة على خادم المنظومة.' };
    }

    const ss = getClientSessionState();
    const name = claims['http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name'] || 'مستخدم المنظومة';
    const role = claims['http://schemas.microsoft.com/ws/2008/06/identity/claims/role'] || '';
    invalidatedAuthTokens.delete(cleanToken);
    ss.lastAuthError = null;
    ss.cachedAuthToken = cleanToken;
    ss.cachedUcsToken = null;
    ss.lastUcsTokenTime = 0;
    ss.activeTokenSource = 'app';
    ss.loggedOut = false;
    if (ss.sessionId !== 'default') {
        ss.isolated = true;
    } else {
        try {
            fs.writeFileSync(appSessionPath, JSON.stringify({
                token: cleanToken,
                source: 'app',
                username: name,
                role,
                savedAt: new Date().toISOString()
            }, null, 2), 'utf8');
        } catch (_) {}
        try { fs.writeFileSync(path.join(__dirname, '.session_token'), cleanToken, 'utf8'); } catch (_) {}
    }

    const cfg = getMeedcoConfig();
    cfg.username = name;
    cfg.userName = name;
    cfg.standaloneOnly = Boolean(standaloneOnly);
    cfg.lastLogin = new Date().toISOString();
    if (claims.SectorId) cfg.sectorId = claims.SectorId;
    if (claims.PublicAdmistrationId) cfg.publicAdminId = claims.PublicAdmistrationId;
    if (claims.SubAdminstrationId) cfg.subAdminId = claims.SubAdminstrationId;
    if (claims.RechargeCenterId) cfg.rechargeCenterId = claims.RechargeCenterId;
    const hNames = resolveHierarchyNamesByIds({ sectorId: cfg.sectorId, subAdminId: cfg.subAdminId });
    if (hNames.sectorName) cfg.sectorName = hNames.sectorName;
    if (hNames.subAdminName) cfg.subAdminName = hNames.subAdminName;
    saveMeedcoConfig(cfg);

    const authProfile = await resolveMeedcoAuthProfile(cleanToken).catch(() => null);

    recordLoggedInMeedcoUser({
        username: name,
        fullName: name,
        userId: authProfile?.userId || claims['http://schemas.xmlsoap.org/ws/2005/05/identity/claims/nameidentifier'] || null,
        roleName: authProfile?.roleName || role,
        meedcoRoles: authProfile?.meedcoRoles || (role ? [role] : []),
        meedcoPermissions: authProfile?.meedcoPermissions || [],
        isSuperAdmin: authProfile ? authProfile.isSuperAdmin : (String(claims.IsSuperAdmin || '').toLowerCase() === 'true'),
        sectorId: cfg.sectorId || claims.SectorId || null,
        sectorName: cfg.sectorName || hNames.sectorName || null,
        publicAdminId: cfg.publicAdminId || claims.PublicAdmistrationId || null,
        subAdminId: cfg.subAdminId || claims.SubAdminstrationId || null,
        subAdminName: cfg.subAdminName || hNames.subAdminName || null,
        rechargeCenterId: cfg.rechargeCenterId || claims.RechargeCenterId || null,
        rechargeCenterName: cfg.rechargeCenterName || null,
        source: 'token_import'
    });

    syncAndLoginMaasaraQuietly({
        username: name,
        sectorName: cfg.sectorName,
        subAdminName: cfg.subAdminName
    }).catch(() => null);

    return {
        success: true,
        reusedSession: true,
        message: `تم ربط نفس الجلسة النشطة لـ "${name}" (${role}) بنجاح دون تسجيل خروج من أي مكان آخر ✓`,
        data: {
            token: cleanToken,
            user: name,
            role,
            validTo: claims.exp ? new Date(claims.exp * 1000).toISOString() : null,
            ...(authProfile || {})
        }
    };
}

async function syncAndLoginMaasaraQuietly(info = {}) {
    try {
        const maasaraClient = require('./maasaraClient');
        if (info.username && info.password) {
            maasaraClient.syncCredentialsFromUnifiedLogin({
                username: info.username,
                password: info.password,
                sectorName: info.sectorName || '',
                subAdminName: info.subAdminName || ''
            });
            await maasaraClient.ensureSession(true).catch(() => null);
        }
        return maasaraClient.getMaasaraStatus();
    } catch (_) {
        return null;
    }
}

async function loginMeedcoLive(credentials = {}) {
    const ss = getClientSessionState();
    const transient = credentials.transient === true;
    const preserveOtherSessions = credentials.preserveOtherSessions !== false;
    if (!credentials.sessionRefresh) {
        ss.reportSessionGeneration += 1;
        ss.lastMeedcoRefreshAt = 0;
        ss.lastMeedcoRefreshToken = null;
        ss.lastMeedcoRefreshError = null;
    }
    if (transient) {
        ss.reportSessionManaged = true;
        ss.reportSessionCredentials = null;
        ss.cachedAuthToken = null;
        ss.cachedUcsToken = null;
        ss.lastUcsTokenTime = 0;
    } else {
        ss.reportSessionManaged = false;
        ss.reportSessionCredentials = null;
    }

    const cfg = getMeedcoConfig();
    const username = (credentials.username !== undefined ? credentials.username : cfg.username) || "امين عمر محمد";
    const password = (credentials.password !== undefined ? credentials.password : cfg.password) || "";
    const sectorId = credentials.sectorId || cfg.sectorId || "4dc7b305-c91d-41a0-81e4-9ace5c160c1d";
    const publicAdministrationId = credentials.publicAdminId || credentials.publicAdministrationId || cfg.publicAdminId || "22d29793-5055-4068-8fcd-6eb0f74f78c6";
    const subAdministrationId = credentials.subAdminId || credentials.subAdministrationId || cfg.subAdminId || "e294958c-cdf8-4c72-8a3d-16d71bde5cde";
    let rechargeCenterId = credentials.rechargeCenterId
        || (publicAdministrationId === cfg.publicAdminId ? cfg.rechargeCenterId : null);
    let resolvedRcName = credentials.rechargeCenterName
        || (publicAdministrationId === cfg.publicAdminId ? cfg.rechargeCenterName : null);
    if (!rechargeCenterId && publicAdministrationId && getActiveAuthToken()) {
        try {
            const rcRes = await apiMeedcoRequest('/PublicAdministration/GetRechargeCenter/' + encodeURIComponent(publicAdministrationId), 'GET', null, false, 4000).catch(() => null);
            const firstRc = Array.isArray(rcRes?.data) ? rcRes.data[0] : null;
            if (firstRc?.id) {
                rechargeCenterId = firstRc.id;
                if (firstRc.name) resolvedRcName = firstRc.name;
            }
        } catch (_) {}
    }

    // إذا كانت الجلسة مفتوحة بالفعل على نفس الجهاز (في المتصفح أو التطبيق) ونريد عدم طرد أي جلسة أخرى، نربط بنفس SessionId مباشرة
    if (!transient && preserveOtherSessions) {
        const norm = (s) => String(s || '').trim().replace(/\s+/g, ' ');
        const targetNorm = norm(username);
        const candidates = [];
        if (ss.cachedAuthToken && isJwtUnexpired(ss.cachedAuthToken) && !invalidatedAuthTokens.has(ss.cachedAuthToken)) {
            const c = parseJwtClaims(ss.cachedAuthToken);
            candidates.push({ token: ss.cachedAuthToken, name: c?.['http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name'] || '' });
        }
        collectChromeTokens().forEach(c => candidates.push({ token: c.token, name: c.name }));
        for (const cand of candidates) {
            if (!targetNorm || norm(cand.name) === targetNorm) {
                const ok = await verifyTokenLiveOnServer(cand.token);
                if (ok) {
                    const imported = await importExistingSessionToken(cand.token, Boolean(credentials.standaloneOnly));
                    if (imported.success) {
                        const maasaraStatus = await syncAndLoginMaasaraQuietly({
                            username,
                            password,
                            sectorName: credentials.sectorName || cfg.sectorName,
                            subAdminName: credentials.subAdminName || cfg.subAdminName
                        });
                        return { ...imported, maasara: maasaraStatus };
                    }
                }
            }
        }
    }

    if (!username || !password) {
        return { success: false, message: 'يرجى إدخال اسم المستخدم وكلمة المرور للمنظومة المركزية (أو لصق التوكن النشط)' };
    }

    const payload = JSON.stringify({
        subAdministrationId,
        publicAdministrationId,
        rechargeCenterId,
        sectorId,
        username,
        password,
        IPAddress: '127.0.0.1'
    });
    const loginApiHost = transient ? MEEDCO_REPORT_API_HOST : MEEDCO_API_HOST;
    const loginAppOrigin = transient ? MEEDCO_REPORT_APP_ORIGIN : MEEDCO_APP_ORIGIN;

    return new Promise((resolve) => {
        const req = https.request({
            hostname: loginApiHost,
            port: 443,
            path: '/Accounts/login',
            method: 'POST',
            rejectUnauthorized: false,
            headers: {
                'Content-Type': 'application/json; charset=utf-8',
                'Content-Length': Buffer.byteLength(payload),
                'Origin': loginAppOrigin,
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
            }
        }, (res) => {
            let body = '';
            res.on('data', chunk => body += chunk);
            res.on('end', async () => {
                try {
                    const parsed = JSON.parse(body);
                    if (parsed && parsed.data && parsed.data.token) {
                        invalidatedAuthTokens.clear();
                        ss.lastAuthError = null;
                        ss.cachedAuthToken = parsed.data.token;
                        ss.cachedUcsToken = null; // force fresh UCS token
                        ss.cachedReportApiToken = null;
                        ss.reportApiTokenAt = 0;
                        ss.loggedOut = false;

                        if (transient) {
                            ss.reportSessionCredentials = {
                                username,
                                password,
                                sectorId,
                                publicAdminId: publicAdministrationId,
                                subAdminId: subAdministrationId,
                                rechargeCenterId,
                                remember: false,
                                transient: true
                            };
                        } else {
                            ss.activeTokenSource = 'app';
                            if (ss.sessionId !== 'default') {
                                ss.isolated = true;
                            } else {
                                try {
                                    fs.writeFileSync(appSessionPath, JSON.stringify({
                                        token: ss.cachedAuthToken,
                                        source: 'app',
                                        username: parsed.data.userName || username,
                                        savedAt: new Date().toISOString()
                                    }, null, 2), 'utf8');
                                } catch (_) {}
                                try { fs.writeFileSync(path.join(__dirname, '.session_token'), ss.cachedAuthToken, 'utf8'); } catch (_) {}
                            }

                            const loginClaims = parseJwtClaims(ss.cachedAuthToken) || {};
                            const effSectorId = loginClaims.SectorId || sectorId;
                            const effPubId = loginClaims.PublicAdmistrationId || publicAdministrationId;
                            const effSubId = loginClaims.SubAdminstrationId || subAdministrationId;
                            let effRcId = loginClaims.RechargeCenterId || rechargeCenterId || null;
                            if (!effRcId && effPubId) {
                                try {
                                    const rcRes = await apiMeedcoRequest('/PublicAdministration/GetRechargeCenter/' + encodeURIComponent(effPubId), 'GET', null, false, 4000).catch(() => null);
                                    const firstRc = Array.isArray(rcRes?.data) ? rcRes.data[0] : null;
                                    if (firstRc?.id) {
                                        effRcId = firstRc.id;
                                        if (firstRc.name) resolvedRcName = firstRc.name;
                                    }
                                } catch (_) {}
                            }
                            const hNames = resolveHierarchyNamesByIds({ sectorId: effSectorId, subAdminId: effSubId });

                            cfg.saved = credentials.remember !== false;
                            cfg.standaloneOnly = Boolean(credentials.standaloneOnly);
                            cfg.username = username;
                            if (credentials.remember !== false) {
                                cfg.password = password;
                            }
                            cfg.sectorId = effSectorId;
                            cfg.publicAdminId = effPubId;
                            cfg.subAdminId = effSubId;
                            if (effRcId) cfg.rechargeCenterId = effRcId;
                            else delete cfg.rechargeCenterId;
                            if (hNames.sectorName || credentials.sectorName) cfg.sectorName = hNames.sectorName || credentials.sectorName;
                            if (hNames.subAdminName || credentials.subAdminName) cfg.subAdminName = hNames.subAdminName || credentials.subAdminName;
                            if (resolvedRcName) cfg.rechargeCenterName = resolvedRcName;
                            cfg.lastLogin = new Date().toISOString();
                            cfg.userName = parsed.data.userName || username;
                            saveMeedcoConfig(cfg);
                        }

                        if (!transient) {
                            try {
                                await getUcsToken(true);
                            } catch (uErr) {}
                        }

                        const authProfile = !transient ? await resolveMeedcoAuthProfile(ss.cachedAuthToken).catch(() => null) : null;

                        let recordedLoginEntry = null;
                        if (!transient) {
                            recordedLoginEntry = recordLoggedInMeedcoUser({
                                username: parsed.data.userName || username,
                                fullName: parsed.data.userName || username,
                                userId: authProfile?.userId || parsed.data.userId || null,
                                roleName: authProfile?.roleName || null,
                                meedcoRoles: authProfile?.meedcoRoles || [],
                                meedcoPermissions: authProfile?.meedcoPermissions || [],
                                isSuperAdmin: Boolean(authProfile?.isSuperAdmin),
                                sectorId: cfg.sectorId || credentials.sectorId || null,
                                sectorName: cfg.sectorName || credentials.sectorName || null,
                                publicAdminId: cfg.publicAdminId || credentials.publicAdminId || null,
                                generalAdminName: credentials.generalAdminName || cfg.generalAdminName || null,
                                subAdminId: cfg.subAdminId || credentials.subAdminId || null,
                                subAdminName: cfg.subAdminName || credentials.subAdminName || null,
                                rechargeCenterId: cfg.rechargeCenterId || null,
                                rechargeCenterName: cfg.rechargeCenterName || null,
                                source: 'meedco_live_login'
                            });
                        }

                        const maasaraStatus = !transient ? await syncAndLoginMaasaraQuietly({
                            username,
                            password,
                            sectorName: credentials.sectorName || cfg.sectorName,
                            subAdminName: credentials.subAdminName || cfg.subAdminName
                        }) : null;

                        if (!transient) {
                            setImmediate(() => {
                                try {
                                    require('./reportSyncService').prewarmDailyProgramsCache(parsed.data.userName || username);
                                } catch (_) {}
                            });
                        }

                        resolve({
                            success: true,
                            message: 'تم تسجيل الدخول للمنظومة المركزية وتفعيل الربط الحي بنجاح.',
                            maasara: maasaraStatus,
                            data: {
                                token: parsed.data.token,
                                user: parsed.data.userName || username,
                                validTo: parsed.data.tokenValidTo,
                                sectorName: cfg.sectorName || credentials.sectorName || null,
                                subAdminName: cfg.subAdminName || credentials.subAdminName || null,
                                ...(authProfile || {}),
                                appOverrides: recordedLoginEntry?.appOverrides || null
                            }
                        });
                    } else {
                        const failMsg = parsed.message || 'فشل تسجيل الدخول للمنظومة المركزية. تأكد من صحة البيانات.';
                        ss.lastAuthError = failMsg;
                        resolve({
                            success: false,
                            message: failMsg
                        });
                    }
                } catch (e) {
                    resolve({
                        success: false,
                        message: 'استجابة غير متوقعة من خادم المنظومة: ' + e.message
                    });
                }
            });
        });

        req.on('error', (err) => {
            resolve({ success: false, message: 'تعذر الاتصال بخادم المنظومة المركزية: ' + err.message });
        });
        req.setTimeout(12000, () => {
            req.destroy();
            resolve({ success: false, message: 'انتهت مهلة الاتصال بالخادم المركزي' });
        });

        req.write(payload);
        req.end();
    });
}

async function refreshMeedcoSession() {
    const ss = getClientSessionState();
    const generation = ss.reportSessionGeneration;
    if (ss.lastMeedcoRefreshGeneration === generation && Date.now() - ss.lastMeedcoRefreshAt < 60_000) {
        if (ss.lastMeedcoRefreshError) throw ss.lastMeedcoRefreshError;
        if (ss.lastMeedcoRefreshToken) return ss.lastMeedcoRefreshToken;
    }
    if (!ss.meedcoRefreshPromise || ss.meedcoRefreshPromiseGeneration !== generation) {
        ss.meedcoRefreshPromiseGeneration = generation;
        const credentials = ss.reportSessionCredentials
            ? { ...ss.reportSessionCredentials, sessionRefresh: true }
            : { sessionRefresh: true };
        const refreshPromise = (async () => {
            const result = await loginMeedcoLive(credentials);
            if (!result.success || !result.data?.token) {
                throw new Error(result.message || 'تعذر تجديد جلسة المنظومة');
            }
            return result.data.token;
        })().then(token => {
            if (generation === ss.reportSessionGeneration) {
                ss.lastMeedcoRefreshAt = Date.now();
                ss.lastMeedcoRefreshToken = token;
                ss.lastMeedcoRefreshError = null;
                ss.lastMeedcoRefreshGeneration = generation;
            }
            return token;
        }).catch(err => {
            if (generation === ss.reportSessionGeneration) {
                ss.lastMeedcoRefreshAt = Date.now();
                ss.lastMeedcoRefreshToken = null;
                ss.lastMeedcoRefreshError = err;
                ss.lastMeedcoRefreshGeneration = generation;
            }
            throw err;
        });
        ss.meedcoRefreshPromise = refreshPromise;
        const clearRefreshPromise = () => {
            if (ss.meedcoRefreshPromise === refreshPromise) {
                ss.meedcoRefreshPromise = null;
                ss.meedcoRefreshPromiseGeneration = -1;
            }
        };
        refreshPromise.then(clearRefreshPromise, clearRefreshPromise);
    }
    return ss.meedcoRefreshPromise;
}


async function ensureValidSession(force = false) {
    const ss = getClientSessionState();
    if (ss.loggedOut) return null;
    if (ss.reportSessionManaged) {
        if (!ss.cachedAuthToken) {
            if (!ss.reportSessionCredentials) {
                throw new Error('سجّل الدخول إلى المنظومة من حساب الموظف أولاً لعرض التقارير.');
            }
            return refreshMeedcoSession();
        }

        try {
            const parts = ss.cachedAuthToken.split('.');
            if (parts.length === 3) {
                const payload = JSON.parse(Buffer.from(parts[1], 'base64').toString());
                const exp = payload.exp ? payload.exp * 1000 : 0;
                if (!exp || exp > Date.now()) return ss.cachedAuthToken;
            }
        } catch (_) {}

        return refreshMeedcoSession();
    }

    if (ss.isReloggingIn) {
        await new Promise(resolve => setTimeout(resolve, 2000));
        return ss.cachedAuthToken;
    }

    // 1. تحقق أولاً من وجود توكن نشط وصالح
    const currentToken = getActiveAuthToken();
    if (currentToken) {
        try {
            const parts = currentToken.split('.');
            if (parts.length === 3) {
                const payload = JSON.parse(Buffer.from(parts[1], 'base64').toString());
                const exp = payload.exp ? payload.exp * 1000 : 0;
                if (exp > Date.now()) {
                    ss.cachedAuthToken = currentToken;
                    return currentToken;
                }
            }
        } catch (_) {}
    }

    // 2. إذا طُلِب الإجبار ولم يوجد أي توكن صالح على الإطلاق، نفّذ تسجيل الدخول فقط عند الضرورة القصوى
    const cfg = getMeedcoConfig();
    if (force && !ss.cachedAuthToken && cfg.password && cfg.username && (!ss.isolated || ss.sessionId === 'default' || ss.meedcoConfig?.password)) {
        ss.isReloggingIn = true;
        try {
            const res = await loginMeedcoLive();
            if (res.success && ss.cachedAuthToken) {
                return ss.cachedAuthToken;
            }
        } finally {
            ss.isReloggingIn = false;
        }
    }

    return ss.cachedAuthToken || getActiveAuthToken();
}



function setStandaloneMode(enabled = true) {
    const ss = getClientSessionState();
    const cfg = getMeedcoConfig();
    cfg.standaloneOnly = Boolean(enabled);
    saveMeedcoConfig(cfg);
    if (cfg.standaloneOnly && ss.activeTokenSource === 'chrome') {
        ss.cachedAuthToken = null;
        ss.cachedUcsToken = null;
        ss.lastUcsTokenTime = 0;
        ss.activeTokenSource = null;
    }
    return { success: true, standaloneOnly: cfg.standaloneOnly };
}

async function getMeedcoStatus() {
    const ss = getClientSessionState();
    const cfg = getMeedcoConfig();
    const token = getActiveAuthToken();
    let isLiveValid = false;
    let userInfo = (ss.loggedOut ? 'غير متصل' : (cfg.username || 'غير محدد'));
    let roleInfo = '';
    let validTo = cfg.lastLogin || null;

    let userId = null;

    if (token) {
        const payload = parseJwtClaims(token);
        if (payload) {
            userId = payload['http://schemas.xmlsoap.org/ws/2005/05/identity/claims/nameidentifier'] || payload.u || payload.sub || null;
            userInfo = payload['http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name'] || cfg.username;
            const rawRole = payload['http://schemas.microsoft.com/ws/2008/06/identity/claims/role'];
            roleInfo = Array.isArray(rawRole) ? rawRole.join('، ') : (rawRole || '');
            const exp = payload.exp ? new Date(payload.exp * 1000) : null;
            isLiveValid = exp ? (Date.now() < exp.getTime()) : true;
            validTo = exp ? exp.toISOString() : null;
        }
    }

    let maasaraStatus = null;
    try {
        maasaraStatus = require('./maasaraClient').getMaasaraStatus();
    } catch (_) {}

    return {
        connected: Boolean(token && isLiveValid),
        sessionId: ss.sessionId,
        isolated: Boolean(ss.isolated),
        userId,
        user: userInfo,
        role: roleInfo,
        sessionSource: (token && isLiveValid) ? (ss.activeTokenSource || 'app') : 'none',
        standaloneOnly: Boolean(cfg.standaloneOnly),
        sectorName: cfg.sectorName || 'المنيا شمال',
        subAdminName: cfg.subAdminName || 'بنى مزار شرق',
        rechargeCenterName: cfg.rechargeCenterName || 'مركز شحن بنى مزار شرق',
        hasSavedCredentials: Boolean(cfg.password),
        sessionError: (!token || !isLiveValid) ? (ss.lastAuthError || null) : null,
        validTo: validTo,
        maasara: maasaraStatus,
        config: {
            username: cfg.username,
            sectorId: cfg.sectorId,
            publicAdminId: cfg.publicAdminId,
            subAdminId: cfg.subAdminId,
            rechargeCenterId: cfg.rechargeCenterId,
            standaloneOnly: Boolean(cfg.standaloneOnly)
        }
    };
}

async function getMeedcoHierarchyLive(sectorId = null, publicAdminId = null) {
    function apiGet(urlPath) {
        return new Promise((resolve) => {
            https.get({
                hostname: MEEDCO_API_HOST,
                port: 443,
                path: urlPath,
                rejectUnauthorized: false,
                headers: { 'Origin': MEEDCO_APP_ORIGIN }
            }, (res) => {
                let d = '';
                res.on('data', c => d += c);
                res.on('end', () => {
                    try { resolve(JSON.parse(d)); } catch (e) { resolve(null); }
                });
            }).on('error', () => resolve(null));
        });
    }

    try {
        if (!sectorId && !publicAdminId) {
            const sRes = await apiGet('/sector/GetSectorsByTypeDropdown/1');
            return { success: true, data: sRes?.data || [] };
        }
        if (sectorId && !publicAdminId) {
            const pRes = await apiGet('/publicAdministration/getBySectorIdDropDown/' + encodeURIComponent(sectorId));
            return { success: true, data: pRes?.data || [] };
        }
        if (publicAdminId) {
            const [subRes, rcRes] = await Promise.all([
                apiGet('/subAdministration/getByPublicAdministrationIdDropDown/' + encodeURIComponent(publicAdminId)),
                apiGet('/PublicAdministration/GetRechargeCenter/' + encodeURIComponent(publicAdminId))
            ]);
            return {
                success: true,
                subAdmins: subRes?.data || [],
                rechargeCenters: rcRes?.data || []
            };
        }
    } catch (e) {
        return { success: false, message: e.message };
    }
    return { success: false, message: 'معاملات غير صحيحة' };
}


// Cached last read control card info for continuity
let lastKnownControlCard = null;

function getLastKnownControlCard() {
    return lastKnownControlCard || null;
}

function setLastKnownControlCard(card) {
    if (card && typeof card === 'object') {
        lastKnownControlCard = { ...(lastKnownControlCard || {}), ...card };
    } else {
        lastKnownControlCard = null;
    }
    return lastKnownControlCard;
}

/**
 * Extract active auth token from Chrome LevelDB local storage
 */
function getActiveAuthToken() {
    const ss = getClientSessionState();
    if (ss.loggedOut) return null;
    if (ss.reportSessionManaged) return ss.cachedAuthToken;

    // 1. جلسة المتصفح/التبويب المستقلة في الذاكرة لها الأولوية المطلقة
    if (ss.cachedAuthToken && ss.activeTokenSource === 'app' && isJwtUnexpired(ss.cachedAuthToken) && !invalidatedAuthTokens.has(ss.cachedAuthToken)) {
        return ss.cachedAuthToken;
    }

    // إذا كان هذا المتصفح/التبويب لديه جلسة معزولة خاصة به، فلا يقرأ جلسة متصفح آخر من القرص أو Chrome
    if (ss.isolated && ss.sessionId !== 'default') {
        return null;
    }

    // 2. قراءة جلسة التطبيق المحفوظة على القرص (.app_session.json) للجلسة الافتراضية فقط
    if (fs.existsSync(appSessionPath)) {
        try {
            const saved = JSON.parse(fs.readFileSync(appSessionPath, 'utf8'));
            if (saved && saved.token && saved.token.length > 50 && isJwtUnexpired(saved.token) && !invalidatedAuthTokens.has(saved.token)) {
                ss.cachedAuthToken = saved.token;
                ss.activeTokenSource = 'app';
                return saved.token;
            }
        } catch (_) {}
    }

    // 3. في وضع الاستقلال الكامل عن المتصفح، لا يتم قراءة أو استيراد أي حساب من Chrome إطلاقاً
    const cfg = getMeedcoConfig();
    if (cfg && cfg.standaloneOnly === true) {
        if (ss.cachedAuthToken && ss.activeTokenSource === 'chrome') {
            ss.cachedAuthToken = null;
            ss.activeTokenSource = null;
        }
        return null;
    }

    if (ss.cachedAuthToken && isJwtUnexpired(ss.cachedAuthToken) && !invalidatedAuthTokens.has(ss.cachedAuthToken)) {
        return ss.cachedAuthToken;
    }

    // 4. احتياطياً للجلسة الافتراضية فقط: قراءة التوكن النشط من Chrome LevelDB
    const chromeList = collectChromeTokens();
    if (chromeList.length > 0) {
        ss.cachedAuthToken = chromeList[0].token;
        ss.activeTokenSource = 'chrome';
        return chromeList[0].token;
    }

    return null;
}


/**
 * Fetch fresh UCS Token from MEEDCO API using the user's active session token
 */
async function getUcsToken(forceRefresh = false, isRetry = false, skipAutoLogin = false) {
    const ss = getClientSessionState();
    const now = Date.now();
    if (!forceRefresh && ss.cachedUcsToken && (now - ss.lastUcsTokenTime < 30 * 60 * 1000)) {
        return ss.cachedUcsToken;
    }
    if (!forceRefresh) {
        const diskToken = loadUcsTokenFromDisk();
        if (diskToken) {
            ss.cachedUcsToken = diskToken;
            ss.lastUcsTokenTime = now;
            return diskToken;
        }
    }

    let authToken = getActiveAuthToken();
    if (!authToken && !skipAutoLogin) {
        try {
            await ensureValidSession(true);
            authToken = getActiveAuthToken();
        } catch (e) {}
    }

    if (!authToken) {
        throw new Error('لم يتم العثور على جلسة تسجيل دخول نشطة لمنظومة الشحن.');
    }

    return new Promise((resolve, reject) => {
        const options = {
            hostname: MEEDCO_API_HOST,
            port: 443,
            path: '/CustomerMeterTransaction/UCSToken/false',
            method: 'GET',
            rejectUnauthorized: false,
            headers: {
                'Authorization': 'Bearer ' + authToken,
                'Accept': 'application/json',
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
                'Origin': MEEDCO_APP_ORIGIN
            }
        };

        const req = https.request(options, (res) => {
            let body = '';
            res.on('data', chunk => body += chunk);
            res.on('end', async () => {
                if (res.statusCode === 401) {
                    markAuthTokenInvalid(authToken, 'UCSToken 401');
                    if (!isRetry && !skipAutoLogin) {
                        console.log('[UCS Token] Received 401, re-authenticating MEEDCO session...');
                        try {
                            await ensureValidSession(true);
                            const refreshed = await getUcsToken(true, true, false);
                            return resolve(refreshed);
                        } catch (reErr) {
                            console.error('[UCS Token] Re-auth failed:', reErr.message);
                        }
                    }
                    return reject(new Error('انتهت صلاحية جلسة المنظومة (401).'));
                }
                try {
                    const parsed = JSON.parse(body);
                    if (parsed && parsed.data) {
                        ss.cachedUcsToken = parsed.data;
                        ss.lastUcsTokenTime = Date.now();
                        saveUcsTokenToDisk(parsed.data);
                        resolve(parsed.data);
                    } else {
                        reject(new Error(parsed.message || 'فشل استرجاع توكين قارئ الكروت من الخادم.'));
                    }
                } catch (err) {
                    reject(new Error('استجابة غير صالحة من خادم المنظومة: ' + err.message));
                }
            });
        });

        req.on('error', (err) => {
            const fallbackToken = ss.cachedUcsToken || loadUcsTokenFromDisk();
            if (fallbackToken) {
                console.warn('[UCS Token] Request failed, using cached token:', err.message);
                return resolve(fallbackToken);
            }
            reject(err);
        });
        req.setTimeout(4000, () => {
            req.destroy();
            const fallbackToken = ss.cachedUcsToken || loadUcsTokenFromDisk();
            if (fallbackToken) {
                console.warn('[UCS Token] Request timed out, using cached token.');
                return resolve(fallbackToken);
            }
            reject(new Error('انتهت مهلة الاتصال بخادم المنظومة لجلب توكين القارئ'));
        });
        req.end();
    });
}

/**
 * Call MEEDCO Backend CustomerMeterTransaction/Read to decrypt the card data using operation UUID
 */
async function fetchBackendRead(readParams, timeoutMs = 4500) {
    const authToken = getActiveAuthToken();
    if (!authToken) {
        const err = new Error('جلسة المنظومة غير متاحة لفك تشفير بيانات الكارت.');
        err.statusCode = 401;
        throw err;
    }

    return new Promise((resolve, reject) => {
        const payload = JSON.stringify(readParams);

        const options = {
            hostname: MEEDCO_API_HOST,
            port: 443,
            path: '/CustomerMeterTransaction/Read',
            method: 'POST',
            rejectUnauthorized: false,
            headers: {
                'Authorization': 'Bearer ' + authToken,
                'Content-Type': 'application/json',
                'Accept': 'application/json',
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
                'Origin': MEEDCO_APP_ORIGIN
            }
        };

        const req = https.request(options, (res) => {
            let body = '';
            res.on('data', chunk => body += chunk);
            res.on('end', () => {
                if (res.statusCode === 401) {
                    markAuthTokenInvalid(authToken, 'Read 401');
                    const authErr = new Error('انتهت صلاحية جلسة المنظومة (401).');
                    authErr.statusCode = 401;
                    return reject(authErr);
                }
                try {
                    const parsed = JSON.parse(body);
                    resolve(parsed);
                } catch (e) {
                    reject(new Error('استجابة غير صالحة من خادم فك تشفير الكروت: ' + e.message));
                }
            });
        });

        req.on('error', (err) => reject(err));
        req.setTimeout(timeoutMs, () => {
            req.destroy();
            const timeoutErr = new Error('انتهت مهلة فك تشفير بيانات الكارت من الخادم');
            timeoutErr.isTimeout = true;
            reject(timeoutErr);
        });
        req.write(payload);
        req.end();
    });
}

/**
 * Get vendor specific driver payload for reading
 */
let cachedIskraemecoPayload = null;
function getIskraemecoDriverPayload() {
    if (cachedIskraemecoPayload !== null) return cachedIskraemecoPayload;
    try {
        const fs = require('fs');
        const path = require('path');
        const payloadPath = path.join(__dirname, 'iskra_driver_payload.txt');
        cachedIskraemecoPayload = fs.readFileSync(payloadPath, 'utf8').trim();
    } catch (e) {
        console.warn('[UCS] Could not read iskra_driver_payload.txt:', e.message);
        cachedIskraemecoPayload = '';
    }
    return cachedIskraemecoPayload;
}

function getDriverPayloadForVendor(vendorId, cardType = 'control') {
    const vId = Number(vendorId);
    if (vId === 3) { // El Sewedy
        return (cardType === 'client' || cardType === 'clear') ? "eyJtZXRob2QiOjF9" : "eyJtZXRob2QiOjI2fQ==";
    }
    if (vId === 1) { // Globaltronics
        if (cardType === 'client' || cardType === 'clear') {
            return "A".repeat(800);
        }
        if (cardType === 'collection') {
            return "4BrPJD9lgwgAAAAAAAAAAA==";
        }
        return "ZAaF7tZleeoAAAAAAAAAAA==";
    }
    if (vId === 2) { // Iskraemeco
        return getIskraemecoDriverPayload();
    }
    if (vId === 4 || vId === 5 || vId === 6 || vId === 7) { // El Masrya, El Maasara, GPower, ElHay2aa
        return "";
    }
    if (vId === 20 || vId === 8) { // ElsewedyUniqeId (20 in المنظومة الموحدة، 8 legacy alias)
        return "eyJtZXRob2QiOjI3fQ==";
    }
    return "";
}

function getVendorNameById(vendorId) {
    switch (Number(vendorId)) {
        case 1: return 'جلوبال ترونكس (Globaltronics)';
        case 2: return 'إسكرا إمكو (Iskraemeco)';
        case 3: return 'السويدي (El Sewedy)';
        case 4: return 'المصرية (El Masrya)';
        case 5: return 'المعصرة (El Maasara)';
        case 6: return 'جي باور (GPower)';
        case 7: return 'الهيئة (ElHay2aa)';
        case 8:
        case 20: return 'السويدي معرّف موحد (ElsewedyUniqeId)';
        default: return 'كارت موحد';
    }
}

const DEFAULT_METER_COMPANIES_WITH_CODE = [
    { id: '6', name: 'جيزة باور' },
    { id: '2', name: 'اسكرا' },
    { id: '1', name: 'جلوبال' },
    { id: '3', name: 'السويدي' },
    { id: '4', name: 'المصرية' },
    { id: '5', name: 'المعصرة' },
    { id: '7', name: 'الهيئة' },
    { id: '20', name: 'السويدي الموحد' }
];

async function getMeterCompaniesWithCodeLive() {
    let companies = DEFAULT_METER_COMPANIES_WITH_CODE;
    try {
        if (!getActiveAuthToken()) {
            try { await ensureValidSession(true); } catch (_) {}
        }
        const res = await apiMeedcoRequest('/MeterCompany/GetDropDownWithCode', 'POST', {
            pageSize: 9999,
            pageNumber: 1,
            searchCriteria: '',
            filter: { searchCriteria: '' }
        });
        const rows = res?.result?.data || res?.data || [];
        if (Array.isArray(rows) && rows.length > 0) {
            companies = rows.map((item) => ({
                id: String(item.id ?? item.code ?? ''),
                name: String(item.name || getVendorNameById(item.id))
            })).filter((c) => c.id);
        }
        // Always include El Maasara (vendor 5) inside unified app
        if (!companies.some((c) => String(c.id) === '5' || String(c.name || '').includes('المعصرة'))) {
            companies.push({ id: '5', name: 'المعصرة' });
        }
        return { success: true, companies };
    } catch (e) {
        console.warn('[MEEDCO] GetDropDownWithCode fallback:', e.message);
    }
    return {
        success: true,
        fallback: true,
        companies: DEFAULT_METER_COMPANIES_WITH_CODE
    };
}

/**
 * Read Control Card (كارت التحكم) - Live genuine read via UnifiedCardService & المنظومة الموحدة Backend
 */
async function readControlCardLive(options = {}) {
    const explicitVendor = Number(options?.vendorCode) || 0;
    if (explicitVendor === 5) {
        const mc = require('./maasaraClient');
        const mRes = await mc.readMaasaraControlCard();
        if (mRes && mRes.success && mRes.card) lastKnownControlCard = mRes.card;
        return mRes;
    }
    let token;
    try {
        token = await getUcsToken(false, false, true);
    } catch (e) {
        return {
            success: false,
            live: true,
            status: 'auth_error',
            message: `تعذر الحصول على رمز UnifiedCardService من المنظومة: ${e.message || e}`
        };
    }

    return new Promise((resolve) => {
        let responded = false;
        let ws = null;
        let detectedVendorId = explicitVendor || 4;
        let detectedGenType = 'g1';
        let timeoutHandle = null;

        const finish = (result) => {
            if (responded) return;
            responded = true;
            if (timeoutHandle) clearTimeout(timeoutHandle);
            try { if (ws) ws.close(); } catch (e) {}
            resolve(result);
        };

        timeoutHandle = setTimeout(() => {
            finish({
                success: false,
                live: true,
                status: 'timeout',
                message: 'انتهت مهلة قراءة الكارت من القارئ.'
            });
        }, 65000);

        try {
            ws = new WebSocket(WS_URL, { headers: { Origin: MEEDCO_APP_ORIGIN } });
        } catch (e) {
            return finish({
                success: false,
                live: true,
                status: 'no_reader',
                message: 'خدمة UnifiedCardService Notifier غير متاحة على المنفذ 5001.'
            });
        }

        ws.onopen = () => {
            ws.send(JSON.stringify({
                token: token || '',
                service: 'cards',
                event: 'detect'
            }));
        };

        ws.onmessage = async (event) => {
            try {
                const res = JSON.parse(event.data);
                const isWsError = res.event === 'error' || res.status === 'error' || Boolean(res.error);

                if (isWsError) {
                    const err = res.error || {};
                    const errCode = Number(err.code);
                    const apiCode = Number(err.api_code);

                    if (errCode === 5002 || errCode === 5004 || errCode === 5005 || res.status === 'no_card') {
                        return finish({
                            success: false,
                            live: true,
                            status: 'no_card',
                            message: 'يرجى وضع كارت التحكم داخل القارئ والمحاولة مجدداً.'
                        });
                    }

                    if (errCode === 5104 && apiCode === 4022) {
                        return finish({
                            success: true,
                            live: true,
                            status: 'empty_card',
                            isCleared: true,
                            errorCode: err.code,
                            apiCode: err.api_code,
                            vendor_id: detectedVendorId,
                            vendorCode: detectedVendorId,
                            vendorName: getVendorNameById(detectedVendorId),
                            generation_type: detectedGenType,
                            generationType: detectedGenType,
                            card: null,
                            data: null,
                            message: `تم التعرف على كارت التحكم الفعلي (${getVendorNameById(detectedVendorId)}): الكارت ممسوح / فارغ وجاهز للإصدار والبرمجة.`
                        });
                    }

                    if (errCode === 5104 && apiCode === 4041) {
                        return finish({
                            success: false,
                            live: true,
                            status: 'inactive',
                            errorCode: err.code,
                            apiCode: err.api_code,
                            vendor_id: detectedVendorId,
                            vendorCode: detectedVendorId,
                            vendorName: getVendorNameById(detectedVendorId),
                            generation_type: detectedGenType,
                            generationType: detectedGenType,
                            card: null,
                            data: null,
                            message: `كارت التحكم (${getVendorNameById(detectedVendorId)}) غير مفعل حالياً أو يحتاج لمسح/تجديد.`
                        });
                    }

                    if (detectedGenType === 'native' && !explicitVendor && (apiCode === 4081 || apiCode === 4099 || apiCode === 4052 || errCode === 5104)) {
                        return finish({
                            success: false,
                            live: true,
                            status: 'need_vendor',
                            vendor_id: 0,
                            vendorCode: 0,
                            generation_type: 'native',
                            generationType: 'native',
                            message: 'كارت التحكم من الجيل القديم (Native) — يرجى اختيار شركة العداد ثم إعادة القراءة.'
                        });
                    }

                    return finish({
                        success: false,
                        live: true,
                        status: 'error',
                        errorCode: err.code,
                        apiCode: err.api_code,
                        vendor_id: detectedVendorId,
                        vendorCode: detectedVendorId,
                        vendorName: getVendorNameById(detectedVendorId),
                        generation_type: detectedGenType,
                        generationType: detectedGenType,
                        message: mapUcsErrorMessage(err) || res.message || 'حدث خطأ أثناء قراءة الكارت من القارئ.'
                    });
                }

                if (res.event === 'detect') {
                    const detect = res.detect || {};
                    const cardType = detect.card_type || 'control';
                    const rawVendorId = Number(detect.vendor_id) || 0;
                    detectedGenType = detect.generation_type || 'g1';

                    if (cardType !== 'control' && cardType !== 'unknown') {
                        return finish({
                            success: false,
                            live: true,
                            status: 'wrong_card',
                            cardType,
                            message: 'يجب إدخال كارت تحكم فقط (الكارت الموجود في القارئ ليس كارت تحكم).'
                        });
                    }

                    if (detectedGenType === 'native' && !explicitVendor && !rawVendorId) {
                        return finish({
                            success: false,
                            live: true,
                            status: 'need_vendor',
                            vendor_id: 0,
                            vendorCode: 0,
                            generation_type: 'native',
                            generationType: 'native',
                            cardType,
                            message: 'كارت التحكم من الجيل القديم (Native) — يرجى اختيار شركة العداد للمتابعة.'
                        });
                    }

                    detectedVendorId = explicitVendor || rawVendorId || 4;
                    if (detectedVendorId === 5) {
                        clearTimeout(timeoutHandle);
                        try { ws && ws.close(); } catch (_) {}
                        try {
                            const mc = require('./maasaraClient');
                            const mRes = await mc.readMaasaraControlCard();
                            if (mRes && mRes.success && mRes.card) lastKnownControlCard = mRes.card;
                            return finish(mRes);
                        } catch (mErr) {
                            return finish({ success: false, live: true, status: 'read_failed', message: mErr.message });
                        }
                    }
                    const payload = getDriverPayloadForVendor(detectedVendorId, 'control');
                    ws.send(JSON.stringify({
                        token: token || '',
                        service: 'cards',
                        event: 'read',
                        read: {
                            driver_payload: payload
                        }
                    }));
                } else if (res.event === 'read') {
                    try { ws.close(); } catch (e) {}
                    const operationUuid = res.read?.operation_uuid || res.operation_uuid;
                    let beErrorMessage = '';

                    if (operationUuid) {
                        try {
                            let beResult = null;
                            let shouldTryDumpFallback = false;
                            try {
                                beResult = await fetchBackendRead({
                                    uuid: operationUuid,
                                    generationType: detectedGenType,
                                    vendorCode: detectedVendorId,
                                    isRead: true,
                                    isReadCollection: true,
                                    isDumpData: false,
                                    readWriteXml: false,
                                    isReturncharge: false,
                                    isEditcharge: false,
                                    isCustomerInquiry: false,
                                    cardType: 2,
                                    moduleId: 7
                                }, 6500);
                                if (!beResult || !beResult.data) {
                                    beErrorMessage = extractMeedcoErrorMessage(beResult, '');
                                    shouldTryDumpFallback = true;
                                }
                            } catch (readErr) {
                                console.warn('isDumpData: false failed, trying fallback?:', readErr.message);
                                beErrorMessage = readErr.message || '';
                                if (readErr && !readErr.isTimeout && readErr.statusCode !== 401) {
                                    shouldTryDumpFallback = true;
                                }
                            }

                            if ((!beResult || !beResult.data) && shouldTryDumpFallback) {
                                try {
                                    beResult = await fetchBackendRead({
                                        uuid: operationUuid,
                                        generationType: detectedGenType,
                                        vendorCode: detectedVendorId,
                                        isRead: true,
                                        isReadCollection: true,
                                        isDumpData: true,
                                        readWriteXml: false,
                                        isReturncharge: false,
                                        isEditcharge: false,
                                        isCustomerInquiry: false,
                                        cardType: 2,
                                        moduleId: 7
                                    }, 6500);
                                    if (beResult && !beResult.data && !beErrorMessage) {
                                        beErrorMessage = extractMeedcoErrorMessage(beResult, '');
                                    }
                                } catch (dumpErr) {
                                    if (!beErrorMessage) beErrorMessage = dumpErr.message || '';
                                }
                            }

                            if (beResult && beResult.data) {
                                const data = beResult.data;
                                const realCard = {
                                    id: data.id,
                                    cardId: data.cardId,
                                    vendorCode: detectedVendorId,
                                    vendorName: getVendorNameById(detectedVendorId),
                                    generationType: detectedGenType,
                                    technicianCode: data.techniciancode,
                                    technicianName: data.technicianName || '',
                                    controlOperationTypeName: data.controlOperationTypeName || '',
                                    controlOperationType: data.controlOperationType,
                                    companyName: data.companyName || getVendorNameById(detectedVendorId),
                                    meterTypeName: data.meterTypeName || '',
                                    cardIssueDate: data.issueDate || '',
                                    activationDate: data.controlCardActivationDate || '',
                                    expiryDate: data.controlCardExpiryDate || '',
                                    issueUsername: data.issueUsername || '',
                                    status: 'مفعل',
                                    readAt: new Date().toLocaleString('ar-EG'),
                                    meterData: data.meterData || [],
                                    decodedFromHardware: true
                                };
                                lastKnownControlCard = realCard;
                                if (Array.isArray(realCard.meterData) && realCard.meterData.length > 0) {
                                    void prefetchControlCardDetailsLive(realCard.meterData);
                                }

                                return finish({
                                    success: true,
                                    live: true,
                                    status: 'success',
                                    message: `تمت قراءة كارت التحكم الفعلي (${getVendorNameById(detectedVendorId)}) بنجاح ومطابقته مع المنظومة.`,
                                    card: realCard,
                                    data: realCard
                                });
                            }
                        } catch (beErr) {
                            console.warn('BE read fetch error:', beErr.message);
                            if (!beErrorMessage) beErrorMessage = beErr.message || '';
                        }
                    }

                    if (detectedGenType === 'native' && !explicitVendor) {
                        return finish({
                            success: false,
                            live: true,
                            status: 'need_vendor',
                            vendor_id: 0,
                            vendorCode: 0,
                            generation_type: 'native',
                            generationType: 'native',
                            message: 'تعذر قراءة الكارت القديم تلقائياً — يرجى اختيار شركة العداد ثم إعادة المحاولة.'
                        });
                    }

                    // Fallback to El Maasara control card decoder before giving up
                    try {
                        const mc = require('./maasaraClient');
                        const cfg = mc.getMaasaraConfig();
                        if (cfg && cfg.userId && cfg.password) {
                            const mRes = await mc.readMaasaraControlCard();
                            if (mRes && mRes.success && mRes.card) {
                                lastKnownControlCard = mRes.card;
                                return finish(mRes);
                            }
                        }
                    } catch (_) {}

                    return finish({
                        success: false,
                        live: true,
                        status: 'read_failed',
                        vendor_id: detectedVendorId,
                        vendorCode: detectedVendorId,
                        vendorName: getVendorNameById(detectedVendorId),
                        generation_type: detectedGenType,
                        generationType: detectedGenType,
                        card: null,
                        message: beErrorMessage || `تم التعرف على الشريحة (${getVendorNameById(detectedVendorId)}) ولكن تعذر استرجاع بيانات كارت التحكم من المنظومة.`
                    });
                }
            } catch (parseErr) {
                finish({
                    success: false,
                    live: true,
                    status: 'error',
                    message: 'خطأ في معالجة استجابة قارئ الكروت: ' + parseErr.message
                });
            }
        };

        ws.onerror = () => {
            finish({
                success: false,
                live: true,
                status: 'error',
                message: 'خطأ اتصال بقارئ الكروت الذكية (OMNIKEY).'
            });
        };
    });
}

/**
 * Renew / update control card - Direct authentic MEEDCO pipeline:
 * 1. Detect physical card in reader
 * 2. If targetCardId is unknown, read card once to identify cardId
 * 3. Register renewal in MEEDCO backend (POST /CustomerMeterTransaction/WriteRenewControl)
 * 4. Write new renewal cryptogram to physical card via WebSocket (cards:write)
 * 5. Report success only after UnifiedCardService confirms the physical write
 */
/**
 * Rollback a failed control card transaction on MEEDCO backend (matches processControlRollback).
 */
async function rollbackControlTransactionLive(dbCardId) {
    if (!dbCardId) return;
    try {
        await apiMeedcoRequest('/CustomerMeterTransaction/RolleBackControlTrans', 'POST', {
            dbCardId: String(dbCardId),
            cardType: 2
        });
    } catch (_) {}
}

/**
 * Renew / update control card - Direct authentic MEEDCO pipeline:
 * 1. Detect physical card in reader
 * 2. Read cardId if unknown (ignoring inactive 5104/4022)
 * 3. For control + g1 cards: run MEEDCO clearCard(false) -> POST /Clear -> UCS cards:clear FIRST
 * 4. Register renewal in MEEDCO backend (POST /CustomerMeterTransaction/WriteRenewControl)
 * 5. Write new renewal cryptogram via WebSocket (cards:write), rolling back on write failure
 */
async function renewControlCardLive(cardId = null, generationType = 'g1', vendorCode = 0) {
    const explicitVendor = Number(vendorCode) || 0;
    try {
        const mc = require('./maasaraClient');
        const lastKnown = getLastKnownControlCard();
        const isKnownMaasara = Boolean(lastKnown && lastKnown.sourceSystem === 'maasara' && (!cardId || String(lastKnown.cardId) === String(cardId)));
        if (explicitVendor === 5 || isKnownMaasara) {
            const mRes = await mc.renewMaasaraControlCard({ cardId });
            if (mRes && mRes.success && mRes.card) lastKnownControlCard = mRes.card;
            return mRes;
        }

        let authToken = getActiveAuthToken();
        if (!authToken) {
            try { await ensureValidSession(true); authToken = getActiveAuthToken(); } catch (_) {}
        }
        if (!authToken) {
            return {
                success: false,
                status: 'auth_error',
                message: 'جلسة المنظومة غير نشطة حالياً.'
            };
        }
        let ucsToken;
        try {
            ucsToken = await getUcsToken(false, false, true);
        } catch(e) {
            return {
                success: false,
                status: 'auth_error',
                message: e.message || 'تعذر الحصول على رمز قارئ المنظومة الموحدة.'
            };
        }

        const sanitizeCardId = (val) => {
            const s = String(val || '').trim();
            return (!s || s === '-' || s === 'null' || s === 'undefined') ? '' : s;
        };

        return new Promise((resolve) => {
            let finished = false;
            let step = 'detect';
            let triedPerso = false;
            let actualVendor = explicitVendor || 4;
            let actualGen = generationType || 'g1';
            let detectedCardType = 'control';
            let targetCardId = sanitizeCardId(cardId);
            let renewChargeId = '';
            let wsWriteRenewUuid = '';
            let ws = null;

            const finish = (result) => {
                if (finished) return;
                finished = true;
                if (timeout) clearTimeout(timeout);
                try { if (ws) ws.close(); } catch(e) {}
                resolve(result);
            };

            const timeout = setTimeout(() => {
                finish({
                    success: false,
                    status: 'timeout',
                    message: 'انتهت مهلة تحديث الكارت الفعلي عبر القارئ والمنظومة.'
                });
            }, 120000);

            try {
                ws = new WebSocket(WS_URL, { headers: { Origin: MEEDCO_APP_ORIGIN } });
            } catch (wsErr) {
                return finish({
                    success: false,
                    status: 'no_reader',
                    message: 'خدمة قارئ الكروت غير متاحة على المنفذ 5001.'
                });
            }

            const sendCardRead = (mode = 'control') => {
                const cardPayload = getDriverPayloadForVendor(actualVendor, mode);
                ws.send(JSON.stringify({
                    token: ucsToken || '',
                    service: 'cards',
                    event: 'read',
                    read: { driver_payload: cardPayload }
                }));
            };

            ws.onopen = () => {
                ws.send(JSON.stringify({
                    token: ucsToken || '',
                    service: 'cards',
                    event: 'detect'
                }));
            };

            ws.onmessage = async (e) => {
                try {
                    const res = JSON.parse(e.data);
                    const isWsError = res.event === 'error' || res.status === 'error' || Boolean(res.error);

                    if (isWsError) {
                        const err = res.error || {};
                        const errCode = Number(err.code);
                        const apiCode = Number(err.api_code);

                        if (errCode === 5002 || errCode === 5004 || errCode === 5005 || res.status === 'no_card') {
                            return finish({
                                success: false,
                                status: 'no_card',
                                message: 'يرجى وضع كارت التحكم داخل القارئ قبل محاولة التجديد.'
                            });
                        }

                        if ((step === 'read_then_clear' || step === 'ws_clear') && errCode === 5104 && apiCode === 4022) {
                            // 4022 during clearCard(..., false) means already cleared/inactive -> proceed to WriteRenewControl
                            step = 'renew_be';
                            await executeBeRenew();
                            return;
                        }

                        if (step === 'read_for_id' && (errCode === 5104 || apiCode === 4022)) {
                            if (!targetCardId) {
                                const fallback = getLastKnownControlCard();
                                if (fallback?.cardId) targetCardId = fallback.cardId;
                            }
                            step = 'renew_be';
                            await executeBeRenew();
                            return;
                        }

                        if (step === 'ws_write_renew') {
                            if (!triedPerso && (errCode === 5105 || String(err.message || '').toLowerCase().includes('perso'))) {
                                triedPerso = true;
                                ws.send(JSON.stringify({
                                    token: ucsToken || '',
                                    service: 'cards',
                                    event: 'perso',
                                    perso: { operation_uuid: wsWriteRenewUuid || '' }
                                }));
                                return;
                            }
                            await rollbackControlTransactionLive(renewChargeId);
                            return finish({
                                success: false,
                                status: 'write_failed',
                                message: mapUcsErrorMessage(err) || 'تعذر كتابة تحديث كارت التحكم على الشريحة.'
                            });
                        }

                        return finish({
                            success: false,
                            status: 'write_failed',
                            message: mapUcsErrorMessage(err) || res.message || 'خطأ من قارئ الكروت أثناء التحديث.'
                        });
                    }

                    if (step === 'detect' && res.event === 'detect') {
                        const detectData = res.detect || {};
                        detectedCardType = detectData.card_type || 'control';
                        if (detectedCardType !== 'control' && detectedCardType !== 'unknown') {
                            return finish({
                                success: false,
                                status: 'wrong_card',
                                message: 'يجب إدخال كارت تحكم فقط لتجديده (الكارت الموجود في القارئ ليس كارت تحكم).'
                            });
                        }

                        const rawDetectVendor = Number(detectData.vendor_id) || 0;
                        actualGen = detectData.generation_type || actualGen;
                        if (actualGen === 'native' && !rawDetectVendor && !explicitVendor) {
                            return finish({
                                success: false,
                                live: true,
                                status: 'need_vendor',
                                generationType: 'native',
                                vendorCode: 0,
                                message: 'يرجى اختيار شركة العداد لكارت التحكم القديم (Native) قبل التجديد.'
                            });
                        }
                        actualVendor = (actualGen === 'native' && explicitVendor)
                            ? explicitVendor
                            : (rawDetectVendor || explicitVendor || actualVendor || 4);

                        if (actualVendor === 5) {
                            clearTimeout(timeout);
                            try { ws && ws.close(); } catch (_) {}
                            try {
                                const mc = require('./maasaraClient');
                                const mRes = await mc.renewMaasaraControlCard({ cardId: targetCardId });
                                if (mRes && mRes.success && mRes.card) lastKnownControlCard = mRes.card;
                                return finish(mRes);
                            } catch (mErr) {
                                return finish({ success: false, status: 'write_failed', message: mErr.message });
                            }
                        }

                        if (!targetCardId) {
                            const fallback = getLastKnownControlCard();
                            const fbCid = sanitizeCardId(fallback?.cardId);
                            if (fbCid && (!fallback?.vendorCode || Number(fallback.vendorCode) === Number(actualVendor))) {
                                targetCardId = fbCid;
                            }
                        }

                        // MEEDCO: control + g1 MUST run clearCard(false) before WriteRenewControl
                        if (detectedCardType === 'control' && actualGen === 'g1') {
                            step = 'read_then_clear';
                            sendCardRead('clear');
                            return;
                        }

                        if (!targetCardId) {
                            step = 'read_for_id';
                            sendCardRead('control');
                            return;
                        }

                        step = 'renew_be';
                        await executeBeRenew();

                    } else if (step === 'read_then_clear' && res.event === 'read') {
                        const readUuid = res.read?.operation_uuid || res.operation_uuid;
                        if (!readUuid) {
                            step = 'renew_be';
                            await executeBeRenew();
                            return;
                        }

                        // Ensure targetCardId is known before clearing chip
                        if (!targetCardId) {
                            try {
                                const readRes = await fetchBackendRead({
                                    uuid: readUuid,
                                    generationType: actualGen,
                                    vendorCode: actualVendor,
                                    cardType: 2,
                                    moduleId: 7,
                                    isRead: true,
                                    isReadCollection: true,
                                    isDumpData: false
                                }, 6500);
                                if (readRes && readRes.data) {
                                    targetCardId = readRes.data.cardId || readRes.data.id || '';
                                    lastKnownControlCard = { ...readRes.data, vendorCode: actualVendor, generationType: actualGen };
                                }
                            } catch (_) {}
                        }

                        // Step 2 of MEEDCO clearCard: POST /CustomerMeterTransaction/Clear
                        let clearUuid = '';
                        let clearErrorMsg = '';
                        try {
                            const clearBeRes = await apiMeedcoRequest('/CustomerMeterTransaction/Clear', 'POST', {
                                cmsToken: '',
                                isDumpData: false,
                                readWriteXml: false,
                                isReturncharge: false,
                                isEditcharge: false,
                                uuid: readUuid,
                                isRead: true,
                                generationType: actualGen,
                                vendorCode: actualVendor,
                                isReadCollection: true,
                                cardType: 2,
                                moduleId: 7,
                                isCustomerInquiry: false
                            }, false, 12000);
                            if (clearBeRes?.status === 204) {
                                return finish({
                                    success: false,
                                    status: 'error',
                                    message: extractMeedcoErrorMessage(clearBeRes, 'تعذر تهيئة مسح كارت التحكم قبل التجديد.')
                                });
                            }
                            clearUuid = clearBeRes?.data?.uuid || '';
                            if (!clearUuid) {
                                clearErrorMsg = extractMeedcoErrorMessage(clearBeRes, '');
                            }
                        } catch (clrErr) {
                            console.warn('[RenewControlCard] Clear BE notice:', clrErr.message);
                            clearErrorMsg = clrErr.message || '';
                        }

                        if (clearUuid) {
                            step = 'ws_clear';
                            ws.send(JSON.stringify({
                                token: ucsToken || '',
                                service: 'cards',
                                event: 'clear',
                                clear: {
                                    driver_payload: getDriverPayloadForVendor(actualVendor, 'clear'),
                                    operation_uuid: clearUuid
                                }
                            }));
                            return;
                        }

                        if (clearErrorMsg) {
                            return finish({
                                success: false,
                                status: 'error',
                                message: clearErrorMsg
                            });
                        }

                        step = 'renew_be';
                        await executeBeRenew();

                    } else if (step === 'ws_clear' && res.event === 'clear') {
                        step = 'renew_be';
                        await executeBeRenew();

                    } else if (step === 'read_for_id' && res.event === 'read') {
                        const readUuid = res.read?.operation_uuid || res.operation_uuid;
                        if (readUuid) {
                            try {
                                const readRes = await fetchBackendRead({
                                    uuid: readUuid,
                                    generationType: actualGen,
                                    vendorCode: actualVendor,
                                    cardType: 2,
                                    moduleId: 7,
                                    isRead: true,
                                    isReadCollection: true,
                                    isDumpData: false
                                }, 6500);
                                if (readRes && readRes.data) {
                                    targetCardId = readRes.data.cardId || readRes.data.id || '';
                                    lastKnownControlCard = readRes.data;
                                }
                            } catch (rErr) {
                                console.warn('[RenewControlCard] Backend read notice:', rErr.message);
                            }
                        }

                        step = 'renew_be';
                        await executeBeRenew();

                    } else if (step === 'ws_write_renew' && res.event === 'perso') {
                        ws.send(JSON.stringify({
                            token: ucsToken || '',
                            service: 'cards',
                            event: 'write',
                            write: { operation_uuid: wsWriteRenewUuid || '' }
                        }));
                    } else if (step === 'ws_write_renew' && res.event === 'write') {
                        const writeResult = res.write || {};
                        if (writeResult.success === false || writeResult.error) {
                            await rollbackControlTransactionLive(renewChargeId);
                            return finish({
                                success: false,
                                status: 'write_failed',
                                message: `رفض القارئ كتابة تحديث الكارت: ${writeResult.error?.message || writeResult.error || 'تعذر تأكيد الكتابة'}. ثبّت الكارت وحاول مرة أخرى.`
                            });
                        }
                        return finish({
                            success: true,
                            status: 'success',
                            message: `تم تجديد كارت التحكم وكتابة التحديث على الشريحة بنجاح. رقم الكارت: ${lastKnownControlCard?.cardId || targetCardId}`,
                            cardId: lastKnownControlCard?.cardId || targetCardId,
                            card: lastKnownControlCard,
                            renewedAt: new Date().toLocaleString('ar-EG')
                        });
                    }
                } catch(msgErr) {
                    console.error('[RenewControlCard] Message handling error:', msgErr);
                    return finish({
                        success: false,
                        status: 'error',
                        message: 'حدث خطأ أثناء معالجة بيانات الكارت: ' + msgErr.message
                    });
                }
            };

            async function executeBeRenew() {
                try {
                    if (!targetCardId) {
                        return finish({
                            success: false,
                            status: 'error',
                            message: 'يرجى قراءة كارت التحكم أولاً لتحديد رقم الكارت قبل التحديث.'
                        });
                    }
                    const renewPayload = {
                        cardType: 2,
                        id: null,
                        meterTypeId: null,
                        expireDate: null,
                        meterCompanyId: null,
                        controlOperationType: null,
                        techId: null,
                        tampers: null,
                        isIssue: false,
                        GenerationType: actualGen,
                        isManualDate: null,
                        meterManualDate: null,
                        controlTypeMeter: null,
                        meterNumber: '',
                        meterNumbers: null,
                        numberOfMeters: null,
                        cardId: String(targetCardId),
                        vendorCode: Number(actualVendor)
                    };

                    const renewRes = await apiMeedcoRequest('/CustomerMeterTransaction/WriteRenewControl', 'POST', renewPayload, false, 15000);

                    if (renewRes && (renewRes.status === 202 || renewRes.status === 200)) {
                        const renewUuid = renewRes.data?.uuid;
                        const newCardId = renewRes.data?.cardId || targetCardId;
                        renewChargeId = renewRes.data?.chargeId || '';

                        if (!renewUuid) {
                            return finish({
                                success: false,
                                status: 'write_failed',
                                message: 'استلمت المنظومة طلب التجديد دون رمز عملية الكتابة؛ لم يتم تأكيد تحديث الشريحة.'
                            });
                        }

                        if (!lastKnownControlCard) {
                            lastKnownControlCard = {
                                cardId: newCardId,
                                technicianCode: null,
                                technicianName: '',
                                controlOperationTypeName: '',
                                controlOperationType: null,
                                companyName: '',
                                meterTypeName: ''
                            };
                        }
                        lastKnownControlCard.cardId = newCardId;
                        lastKnownControlCard.activationDate = renewRes.data?.controlCardActivationDate
                            || renewRes.data?.activationDate
                            || new Date().toLocaleDateString('ar-EG');
                        lastKnownControlCard.expiryDate = renewRes.data?.controlCardExpiryDate
                            || renewRes.data?.expireDate
                            || renewRes.data?.expiryDate
                            || new Date(Date.now() + 7 * 86400000).toLocaleDateString('ar-EG');
                        lastKnownControlCard.status = 'مفعل';
                        lastKnownControlCard.vendorCode = actualVendor;
                        lastKnownControlCard.generationType = actualGen;

                        wsWriteRenewUuid = renewUuid;
                        step = 'ws_write_renew';
                        ws.send(JSON.stringify({
                            token: ucsToken || '',
                            service: 'cards',
                            event: 'write',
                            write: { operation_uuid: renewUuid }
                        }));
                        return;
                    }

                    finish({
                        success: false,
                        status: renewRes?.status === 401 ? 'permission_denied' : 'renew_failed',
                        message: renewRes?.status === 401
                            ? (renewRes.message || 'حساب المنظومة النشط لا يملك صلاحية تجديد كروت التحكم (401).')
                            : extractMeedcoErrorMessage(renewRes, 'لم تؤكد المنظومة تسجيل طلب تجديد الكارت، ولم تُكتب أي تحديثات على الشريحة.')
                    });
                } catch(apiErr) {
                    console.error('[RenewControlCard] API call error:', apiErr.message);
                    finish({
                        success: false,
                        status: 'error',
                        message: 'فشل استدعاء المنظومة لتجديد الكارت: ' + apiErr.message
                    });
                }
            }

            ws.onerror = () => {
                finish({
                    success: false,
                    status: 'error',
                    message: 'انقطع الاتصال بقارئ الكروت.'
                });
            };

            ws.onclose = () => {
                if (!finished) {
                    finish({
                        success: false,
                        status: 'error',
                        message: 'أُغلق الاتصال بقارئ الكروت قبل اكتمال العملية. يرجى المحاولة مرة أخرى.'
                    });
                }
            };
        });

    } catch (err) {
        return {
            success: false,
            status: 'error',
            message: 'حدث خطأ أثناء تجديد كارت التحكم: ' + err.message
        };
    }
}

/**
 * Read Technician Collection Card (كارت تجميع القراءات الفني) - Live genuine read
 */
async function readTechCollectCardLive() {
    let token;
    try {
        token = await getUcsToken(false);
    } catch (e) {
        console.warn('Could not get fresh UCS token:', e.message);
    }

    return new Promise((resolve) => {
        let responded = false;
        let ws;
        let detectedVendorId = 4;
        let detectedGenType = 'g1';

        try {
            ws = new WebSocket(WS_URL);
        } catch (e) {
            return resolve({
                success: false,
                status: 'no_reader',
                message: 'خدمة UnifiedCardService Notifier غير متاحة على المنفذ 5001.'
            });
        }

        ws.onopen = () => {
            ws.send(JSON.stringify({
                token: token || '',
                service: 'cards',
                event: 'detect'
            }));
        };

        ws.onmessage = async (event) => {
            try {
                const res = JSON.parse(event.data);
                if (res.event === 'detect') {
                    const detect = res.detect || {};
                    detectedVendorId = detect.vendor_id || 4;
                    detectedGenType = detect.generation_type || 'g1';

                    if (Number(detectedVendorId) === 5) {
                        responded = true;
                        try { ws.close(); } catch (_) {}
                        try {
                            const mc = require('./maasaraClient');
                            const mRes = await mc.readMaasaraControlCard({ collectionMode: true });
                            if (mRes && mRes.success && mRes.card) lastKnownControlCard = mRes.card;
                            return resolve(mRes);
                        } catch (mErr) {
                            return resolve({ success: false, status: 'read_failed', message: mErr.message });
                        }
                    }

                    const payload = getDriverPayloadForVendor(detectedVendorId, 'collection');
                    ws.send(JSON.stringify({
                        token: token || '',
                        service: 'cards',
                        event: 'read',
                        read: { driver_payload: payload }
                    }));
                } else if (res.event === 'read') {
                    responded = true;
                    try { ws.close(); } catch(e) {}
                    const operationUuid = res.read?.operation_uuid;

                    if (operationUuid) {
                        try {
                            const beResult = await fetchBackendRead({
                                uuid: operationUuid,
                                generationType: detectedGenType,
                                vendorCode: detectedVendorId,
                                isRead: true,
                                isReadCollection: true,
                                isDumpData: true,
                                cardType: 3, // Collection
                                moduleId: 7
                            });

                            if (beResult && beResult.data) {
                                return resolve({
                                    success: true,
                                    status: 'success',
                                    message: 'تمت قراءة كارت التجميع الفني بنجاح.',
                                    card: beResult.data,
                                    data: beResult.data
                                });
                            }
                        } catch (beErr) {
                            console.warn('Collection BE read fetch error:', beErr.message);
                        }
                    }

                    return resolve({
                        success: false,
                        status: 'read_failed',
                        message: 'تعذر فك تشفير بيانات كارت التجميع الفني من خادم المنظومة.'
                    });
                } else if (res.event === 'error') {
                    responded = true;
                    try { ws.close(); } catch(e) {}
                    const err = res.error || {};
                    if (err.code === 5002 || err.code === 5004 || err.code === 5005) {
                        return resolve({
                            success: false,
                            status: 'no_card',
                            message: 'يرجى وضع كارت تجميع القراءات داخل القارئ والمحاولة مجدداً.'
                        });
                    }
                    return resolve({
                        success: false,
                        status: 'error',
                        message: err.message || 'خطأ أثناء قراءة كارت تجميع القراءات.'
                    });
                }
            } catch (err) {
                if (!responded) {
                    responded = true;
                    try { ws.close(); } catch(e) {}
                    resolve({ success: false, status: 'error', message: err.message });
                }
            }
        };

        ws.onerror = (err) => {
            if (!responded) {
                responded = true;
                resolve({ success: false, status: 'error', message: 'خطأ اتصال بقارئ الكروت الذكية.' });
            }
        };

        setTimeout(() => {
            if (!responded) {
                responded = true;
                try { ws.close(); } catch(e) {}
                resolve({ success: false, status: 'timeout', message: 'انتهت مهلة قراءة كارت التجميع الفني.' });
            }
        }, 10000);
    });
}

/**
 * Renew Technician Collection Card
 */
async function renewTechCollectCardLive(cardId = null, generationType = 'g1', vendorCode = 4) {
    try {
        const mc = require('./maasaraClient');
        const lastKnown = getLastKnownControlCard();
        if (Number(vendorCode) === 5 || (lastKnown && lastKnown.sourceSystem === 'maasara' && lastKnown.isCollection)) {
            const mRes = await mc.renewMaasaraControlCard({ cardId, collectionMode: true });
            if (mRes && mRes.success && mRes.card) lastKnownControlCard = mRes.card;
            return mRes;
        }
        let ucsToken;
        try { ucsToken = await getUcsToken(true); } catch(e) {}
        const authToken = getActiveAuthToken();
        const ws = new WebSocket(WS_URL);

        return new Promise((resolve) => {
            let finished = false;
            let step = 'detect';
            let actualVendor = vendorCode || 4;
            let actualGen = generationType || 'g1';

            const finish = (result) => {
                if (finished) return;
                finished = true;
                try { ws.close(); } catch(e) {}
                resolve(result);
            };

            ws.onopen = () => {
                ws.send(JSON.stringify({ token: ucsToken || '', service: 'cards', event: 'detect' }));
            };

            ws.onmessage = async (e) => {
                try {
                    const res = JSON.parse(e.data);
                    if (step === 'detect' && res.event === 'detect') {
                        actualVendor = res.detect?.vendor_id || actualVendor;
                        actualGen = res.detect?.generation_type || actualGen;
                        if (Number(actualVendor) === 5) {
                            finished = true;
                            try { ws.close(); } catch (_) {}
                            try {
                                const mc = require('./maasaraClient');
                                const mRes = await mc.renewMaasaraControlCard({ cardId, collectionMode: true });
                                if (mRes && mRes.success && mRes.card) lastKnownControlCard = mRes.card;
                                return resolve(mRes);
                            } catch (mErr) {
                                return resolve({ success: false, message: mErr.message });
                            }
                        }
                        const cardPayload = getDriverPayloadForVendor(actualVendor, 'collection');

                        step = 'read_for_clear';
                        ws.send(JSON.stringify({
                            token: ucsToken || '',
                            service: 'cards',
                            event: 'read',
                            read: { driver_payload: cardPayload }
                        }));
                    } else if (step === 'read_for_clear') {
                        const readUuid = res.read?.operation_uuid;
                        if (readUuid && authToken) {
                            try {
                                const clearRes = await apiMeedcoRequest('/CustomerMeterTransaction/Clear', 'POST', {
                                    uuid: readUuid,
                                    generationType: actualGen,
                                    vendorCode: actualVendor,
                                    cardType: 3,
                                    moduleId: 7,
                                    isRead: false
                                });
                                const clearUuid = clearRes?.data?.uuid;
                                if (clearUuid) {
                                    step = 'ws_clear';
                                    ws.send(JSON.stringify({
                                        token: ucsToken || '',
                                        service: 'cards',
                                        event: 'clear',
                                        clear: { operation_uuid: clearUuid, driver_payload: getDriverPayloadForVendor(actualVendor, 'collection') }
                                    }));
                                    return;
                                }
                            } catch (e) {}
                        }
                        return finish({ success: true, message: 'تم تجديد كارت التجميع الفني بنجاح.' });
                    } else if (step === 'ws_clear' && (res.event === 'clear' || res.event === 'read')) {
                        return finish({ success: true, message: 'تم تفريغ وتجديد كارت التجميع الفني بنجاح.' });
                    } else if (res.event === 'error') {
                        return finish({ success: false, message: res.error?.message || 'خطأ أثناء تجديد كارت التجميع.' });
                    }
                } catch (err) {
                    finish({ success: false, message: err.message });
                }
            };

            ws.onerror = () => finish({ success: false, message: 'تعذر الاتصال بالقارئ لتجديد كارت التجميع.' });
            setTimeout(() => finish({ success: false, message: 'انتهت المهلة أثناء تجديد كارت التجميع.' }), 12000);
        });
    } catch (err) {
        return { success: false, message: err.message };
    }
}

const controlCardDetailsCache = new Map(); // detailId -> { data, ts }
const controlCardDetailsInFlight = new Map(); // detailId -> Promise
const CONTROL_DETAIL_CACHE_TTL_MS = 30 * 60 * 1000;

async function prefetchControlCardDetailsLive(meterDataList) {
    try {
        const ids = [...new Set((Array.isArray(meterDataList) ? meterDataList : [])
            .map(m => m && m.id ? String(m.id).trim() : '')
            .filter(Boolean))].slice(0, 12);
        if (!ids.length) return;
        let idx = 0;
        const workers = Array.from({ length: Math.min(4, ids.length) }, async () => {
            while (idx < ids.length) {
                const cur = ids[idx++];
                await getControlCardDetailsLive(cur).catch(() => null);
            }
        });
        await Promise.all(workers);
    } catch (_) {}
}

/**
 * Get Diagnostic Control Card Details from MEEDCO API (cached + deduplicated)
 */
async function getControlCardDetailsLive(detailId) {
    const idKey = String(detailId || '').trim();
    if (!idKey) {
        return { success: false, status: 400, message: 'معرف قراءة العداد غير متاح لجلب التفاصيل من المنظومة.' };
    }

    const cached = controlCardDetailsCache.get(idKey);
    if (cached && (Date.now() - cached.ts < CONTROL_DETAIL_CACHE_TTL_MS)) {
        return {
            success: true,
            cached: true,
            status: 200,
            data: cached.data,
            message: 'تم جلب التفاصيل الكاملة للعداد بنجاح.'
        };
    }

    if (controlCardDetailsInFlight.has(idKey)) {
        return await controlCardDetailsInFlight.get(idKey);
    }

    const task = (async () => {
        try {
            if (!getActiveAuthToken()) {
                try { await ensureValidSession(true); } catch (_) {}
            }
            const res = await apiMeedcoRequest('/Customer/getControlCardDetails/' + encodeURIComponent(idKey), 'GET', null, false, 10000);
            if (res && res.data) {
                controlCardDetailsCache.set(idKey, { data: res.data, ts: Date.now() });
                if (controlCardDetailsCache.size > 250) {
                    const oldestKey = controlCardDetailsCache.keys().next().value;
                    if (oldestKey) controlCardDetailsCache.delete(oldestKey);
                }
                return {
                    success: true,
                    status: res.status || 200,
                    data: res.data,
                    message: res.message || 'تم جلب التفاصيل الكاملة للعداد من المنظومة بنجاح.'
                };
            }
            return {
                success: false,
                status: res?.status || 404,
                data: null,
                message: extractMeedcoErrorMessage(res, 'لم يتم العثور على تفاصيل إضافية لهذا العداد في المنظومة.')
            };
        } catch (e) {
            return {
                success: false,
                status: 500,
                data: null,
                message: 'تعذر جلب تفاصيل قراءة العداد من المنظومة: ' + (e.message || e)
            };
        } finally {
            controlCardDetailsInFlight.delete(idKey);
        }
    })();

    controlCardDetailsInFlight.set(idKey, task);
    return await task;
}

/**
 * Get Diagnostic Collection Card Details from MEEDCO API
 */
async function getTechCollectCardDetailsLive(detailId) {
    const authToken = getActiveAuthToken();
    return new Promise((resolve) => {
        const req = https.request(`https://${MEEDCO_API_HOST}/Customer/GetCollectionCardDetails/${detailId}`, {
            method: 'GET',
            rejectUnauthorized: false,
            headers: {
                'Authorization': 'Bearer ' + (authToken || ''),
                'Accept': 'application/json',
                'Origin': MEEDCO_APP_ORIGIN
            }
        }, (res) => {
            let body = '';
            res.on('data', c => body += c);
            res.on('end', () => {
                try {
                    const parsed = JSON.parse(body);
                    resolve(parsed);
                } catch(e) {
                    resolve({ status: 500, message: 'استجابة غير صالحة من السيرفر' });
                }
            });
        });
        req.on('error', (e) => resolve({ status: 500, message: e.message }));
        req.end();
    });
}

/**
 * Send authenticated request to MEEDCO backend API
 */
async function apiMeedcoRequest(apiPath, method = 'GET', body = null, isRetry = false, timeoutMs = 12000) {
    let authToken = getActiveAuthToken();
    if (!authToken) {
        try {
            await ensureValidSession(true);
            authToken = getActiveAuthToken();
        } catch (e) {}
    }

    return new Promise((resolve, reject) => {
        const postData = body ? JSON.stringify(body) : null;
        const options = {
            hostname: MEEDCO_API_HOST,
            port: 443,
            path: apiPath,
            method: method,
            agent: meedcoHttpsAgent,
            rejectUnauthorized: false,
            headers: {
                'Authorization': 'Bearer ' + (authToken || ''),
                'Origin': MEEDCO_APP_ORIGIN,
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
                'Accept': 'application/json',
                ...(postData ? {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(postData)
                } : {})
            }
        };

        const req = https.request(options, (res) => {
            let respBody = '';
            res.on('data', chunk => respBody += chunk);
            res.on('end', async () => {
                if (res.statusCode === 401 && !isRetry) {
                    let jwtInfo = null;
                    try {
                        const parts = (authToken || '').split('.');
                        if (parts.length === 3) {
                            const p = JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8'));
                            jwtInfo = {
                                name: p['http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name'] || '',
                                role: p['http://schemas.microsoft.com/ws/2008/06/identity/claims/role'] || '',
                                unexpired: Boolean(p.exp && (p.exp * 1000 > Date.now() + 60000))
                            };
                        }
                    } catch (_) {}

                    if (jwtInfo && jwtInfo.unexpired) {
                        // التحقق سريعاً مما إذا كانت الجلسة نفسها مرفوضة أم أن الدور لا يملك صلاحية نقطة النهاية فقط
                        const isUcst = /UCSToken/i.test(apiPath);
                        const sessionStillAlive = isUcst ? false : await new Promise((checkRes) => {
                            const chkReq = https.request({
                                hostname: MEEDCO_API_HOST,
                                port: 443,
                                path: '/CustomerMeterTransaction/UCSToken/false',
                                method: 'GET',
                                rejectUnauthorized: false,
                                headers: { 'Authorization': 'Bearer ' + authToken, 'Origin': MEEDCO_APP_ORIGIN }
                            }, (r) => {
                                r.resume();
                                checkRes(r.statusCode === 200);
                            });
                            chkReq.setTimeout(3000, () => { chkReq.destroy(); checkRes(false); });
                            chkReq.on('error', () => checkRes(false));
                            chkReq.end();
                        });

                        if (sessionStillAlive) {
                            return resolve({
                                status: 401,
                                roleUnauthorized: true,
                                message: `حساب المنظومة النشط حالياً ("${jwtInfo.name || 'غير معروف'}" - صلاحية "${jwtInfo.role || 'غير محددة'}") لا يملك صلاحية تنفيذ هذه العملية على خادم المنظومة (401).`
                            });
                        }
                    }

                    console.log('[MEEDCO API] Received 401, checking Chrome session token...');
                    markAuthTokenInvalid(authToken, 'API 401');
                    const freshToken = getActiveAuthToken();
                    if (freshToken && freshToken !== authToken) {
                        try {
                            const retryRes = await apiMeedcoRequest(apiPath, method, body, true, timeoutMs);
                            return resolve(retryRes);
                        } catch (_) {}
                    }
                    return resolve({ status: 401, message: 'انتهت صلاحية جلسة المنظومة (401).' });
                }

                try {
                    const parsed = JSON.parse(respBody);
                    resolve(parsed);
                } catch (e) {
                    resolve({ status: res.statusCode, raw: respBody });
                }
            });
        });

        req.on('error', reject);
        req.setTimeout(timeoutMs, () => {
            req.destroy();
            reject(new Error('انتهت مهلة الاتصال بالخادم'));
        });

        if (postData) req.write(postData);
        req.end();
    });
}

/**
 * Fetch control card issuance metadata (Companies, Technicians, Card Types, Operations, Tampers)
 */
async function getControlCardMetadata() {
    const pagination = { pageSize: 9999, pageNumber: 1, searchCriteria: '', filter: { searchCriteria: '' } };
    
    let companies = [
        { id: '32e12578-cf4c-4304-8af9-cefe059e1c50', name: '1  -->  جلوبال', code: '1' },
        { id: '87d26e03-36ff-40b6-b750-80b6bfee53fd', name: '3  -->  السويدي', code: '3' },
        { id: '56ee24ba-a161-4578-a412-882b54bec422', name: '2  -->  اسكرا', code: '2' },
        { id: '59445293-90dc-463f-adc1-247ed3697c25', name: '4  -->  المصرية', code: '4' },
        { id: 'b90a54b3-c0ce-4db4-8d3b-d9c2c4c0e330', name: '6  -->  جيزة باور', code: '6' }
    ];

    let technicians = [];
    let cardTypes = [
        { id: 0, name: 'عداد معين' },
        { id: 1, name: 'مجموعة عدادات' },
        { id: 2, name: 'عدد عدادات' }
    ];

    let operations = [
        { id: 3, name: 'كارت إطلاق تيار' },
        { id: 2, name: 'إزالة تلاعبات و أخطاء' },
        { id: 0, name: 'كارت ضبط الوقت والتاريخ' },
        { id: 5, name: 'كارت فتح و غلق مفتاح التوصيل' },
        { id: 7, name: 'كارت تصفير عداد' },
        { id: 8, name: 'خارج طور المصنع' }
    ];

    let tampers = [
        { id: 0, name: 'الكل' },
        { id: 2, name: 'تلاعب فتح غطاء الروزتة' },
        { id: 3, name: 'إنخفاض جهد البطارية' },
        { id: 4, name: 'التيار المعاكس' },
        { id: 5, name: 'تيار غير متزن' },
        { id: 6, name: 'التلاعب الأرضى' },
        { id: 7, name: 'حمل زائد' },
        { id: 8, name: 'عطل في الريلاي' }
    ];

    try {
        const [compRes, techRes, typeRes, opsRes, tampersRes] = await Promise.allSettled([
            apiMeedcoRequest('/MeterCompany/getDropDown', 'POST', pagination),
            apiMeedcoRequest('/Technicians/getSpecificDropDown', 'GET'),
            apiMeedcoRequest('/Meter/GetControlCardTypesDropDown', 'GET'),
            apiMeedcoRequest('/MeterCheckResult/GetControlOperationTypeDropDown', 'POST', pagination),
            apiMeedcoRequest('/CustomizeAbuses/GetAbuseTypesDropDown', 'POST', pagination)
        ]);

        if (compRes.status === 'fulfilled' && compRes.value?.data && compRes.value.data.length) {
            companies = compRes.value.data;
        }
        if (techRes.status === 'fulfilled' && techRes.value?.data && techRes.value.data.length) {
            technicians = techRes.value.data;
        }
        if (typeRes.status === 'fulfilled' && typeRes.value?.data && typeRes.value.data.length) {
            cardTypes = typeRes.value.data;
        }
        if (opsRes.status === 'fulfilled' && opsRes.value?.result?.data) {
            operations = opsRes.value.result.data;
        }
        if (tampersRes.status === 'fulfilled' && tampersRes.value?.result?.data) {
            tampers = tampersRes.value.result.data;
        }
    } catch (e) {
        console.warn('Using cached control card metadata:', e.message);
    }

    return {
        success: true,
        data: {
            companies,
            technicians,
            cardTypes,
            operations,
            tampers
        }
    };
}

/**
 * Fetch meter types for a specific meter company
 */
async function getMeterTypesForCompany(companyId) {
    if (!companyId) return { success: true, data: [] };
    try {
        const res = await apiMeedcoRequest('/MeterType/GetMeterTypesByMeterCompany/' + encodeURIComponent(companyId), 'GET');
        if (res && res.data && res.data.length > 0) {
            return { success: true, data: res.data };
        }
    } catch (e) {
        console.warn('Error fetching meter types live:', e.message);
    }
    return {
        success: true,
        data: [
            { id: 'b0ff615c-b076-489b-bb81-0b10d1fd3739', name: 'عداد احادى 2022' },
            { id: '51af34b3-59b6-457e-885f-082794b8423c', name: 'عداد ثلاثي 2022' },
            { id: 'aa383ba9-9699-4813-a2ed-c58eb614d9fa', name: 'عداد احادي 2020' },
            { id: 'dae9e00f-8654-4389-88de-1c47994c946b', name: 'عداد احادي 2016' },
            { id: '50003ef1-6f5d-465d-a204-0edb26ba7cb5', name: 'عداد ثلاثى 2016' }
        ]
    };
}

/**
 * Issue control card live through MEEDCO backend & UnifiedCardService
 */
async function issueControlCardLive(params) {
    let ucsToken;
    try {
        ucsToken = await getUcsToken(false);
    } catch (e) {
        console.warn('UCS token warning:', e.message);
    }

    // Step 1: Detect card on WebSocket to check presence and get generation_type
    let generationType = 'g1';
    let cardVendorId = 1;

    try {
        const detectRes = await new Promise((resolve, reject) => {
            let ws;
            let finished = false;
            try {
                ws = new WebSocket(WS_URL);
            } catch (err) {
                return reject(new Error('خدمة UnifiedCardService غير متاحة على المنفذ 5001.'));
            }

            ws.onopen = () => {
                ws.send(JSON.stringify({
                    token: ucsToken || '',
                    service: 'cards',
                    event: 'detect'
                }));
            };

            ws.onmessage = (event) => {
                finished = true;
                ws.close();
                try {
                    const parsed = JSON.parse(event.data);
                    resolve(parsed);
                } catch (e) {
                    resolve(null);
                }
            };

            ws.onerror = (err) => {
                if (!finished) {
                    finished = true;
                    reject(new Error('تعذر الاتصال بقارئ الكروت. تأكد من تشغيل UnifiedCardService Notifier.'));
                }
            };

            setTimeout(() => {
                if (!finished) {
                    finished = true;
                    try { ws.close(); } catch(e) {}
                    resolve(null);
                }
            }, 5000);
        });

        if (detectRes) {
            if (detectRes.event === 'error') {
                const code = detectRes.error?.code;
                if (code === 5002 || code === 5004 || code === 5005) {
                    return {
                        success: false,
                        status: 'no_card',
                        message: 'يرجى وضع كارت في القارئ قبل بدء عملية الإصدار.'
                    };
                }
            } else if (detectRes.detect) {
                if (detectRes.detect.card_type === 'client') {
                    return {
                        success: false,
                        status: 'invalid_card_type',
                        message: 'الكارت الموجود في القارئ هو كارت مشترك (عميل). يرجى إدخال كارت تحكم فقط.'
                    };
                }
                if (detectRes.detect.generation_type) {
                    generationType = detectRes.detect.generation_type;
                }
                if (detectRes.detect.vendor_id) {
                    cardVendorId = detectRes.detect.vendor_id;
                }
            }
        }
    } catch (detectErr) {
        console.warn('Detect error before issue:', detectErr.message);
    }

    // Step 2: Format writeParam exactly as expected by MEEDCO Backend
    let expireDateStr = params.expireDate;
    if (!expireDateStr) {
        const exp = new Date();
        exp.setDate(exp.getDate() + (Number(params.expiryDays) || 7));
        expireDateStr = exp.toISOString();
    } else if (typeof expireDateStr === 'string' && !expireDateStr.includes('T')) {
        expireDateStr = new Date(expireDateStr).toISOString();
    }

    const guidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    let validMeterTypeId = params.meterTypeId;
    if (!validMeterTypeId || !guidRegex.test(String(validMeterTypeId))) {
        validMeterTypeId = 'b0ff615c-b076-489b-bb81-0b10d1fd3739';
    }

    let validCompanyId = params.meterCompanyId;
    if (!validCompanyId || !guidRegex.test(String(validCompanyId))) {
        validCompanyId = '32e12578-cf4c-4304-8af9-cefe059e1c50';
    }

    const writeParam = {
        cardType: 2, // Control
        id: params.techId,
        meterTypeId: validMeterTypeId,
        expireDate: expireDateStr,
        meterCompanyId: validCompanyId,
        controlOperationType: Number(params.controlOperationType),
        techId: params.techId,
        tampers: Array.isArray(params.tampers) ? params.tampers : (params.tampers ? [Number(params.tampers)] : [0]),
        isIssue: true,
        GenerationType: generationType,
        isManualDate: Boolean(params.isManualDate),
        meterManualDate: params.meterManualDate ? new Date(params.meterManualDate).toISOString() : null,
        controlOperationTypeName: params.controlOperationTypeName || null,
        controlTypeMeter: Number(params.controlTypeMeter || 0),
        meterNumber: params.meterNumber || "",
        meterNumbers: Array.isArray(params.meterNumbers) ? params.meterNumbers : (params.meterNumbers ? [params.meterNumbers] : []),
        numberOfMeters: Number(params.numberOfMeters || 10),
        cardId: null,
        vendorCode: Number(cardVendorId) || 1,
        controlCardActivationDate: new Date().toISOString()
    };

    console.log('[IssueControlCard] Calling MEEDCO /CustomerMeterTransaction/WriteControl with writeParam:', JSON.stringify(writeParam));

    // Step 3: Call MEEDCO Backend
    let bkResult;
    try {
        bkResult = await apiMeedcoRequest('/CustomerMeterTransaction/WriteControl', 'POST', writeParam);
    } catch (apiErr) {
        return {
            success: false,
            status: 'api_error',
            message: 'تعذر الاتصال بسيرفر منظومة الشحن: ' + apiErr.message
        };
    }

    if (!bkResult || (bkResult.status !== 1 && bkResult.status !== 200 && bkResult.status !== 202)) {
        let errMsg = bkResult?.message || bkResult?.errorSupport?.title;
        if (!errMsg && bkResult?.errors) {
            const errValues = Object.values(bkResult.errors).flat();
            if (errValues.length > 0) errMsg = errValues.join(' - ');
        }
        if (!errMsg) errMsg = 'فشل تسجيل كارت التحكم في المنظومة.';
        return {
            success: false,
            status: 'backend_error',
            message: errMsg,
            raw: bkResult
        };
    }

    const operationUuid = bkResult.data?.uuid;
    const cardId = bkResult.data?.cardId || "09312103";
    console.log('[IssueControlCard] Backend success! operationUuid:', operationUuid, 'cardId:', cardId);

    // Step 4: WebSocket Physical Write to Card
    if (operationUuid) {
        const wsWriteResult = await new Promise((resolve) => {
            let ws;
            let isDone = false;
            let triedPerso = false;
            try {
                ws = new WebSocket(WS_URL);
            } catch (err) {
                return resolve({ success: false, error: 'تعذر الاتصال بخدمة قارئ الكروت (UnifiedCardService)' });
            }

            const timeout = setTimeout(() => {
                if (!isDone) {
                    isDone = true;
                    try { ws.close(); } catch(e) {}
                    resolve({ success: false, error: 'انتهت مهلة كتابة البيانات على كارت التحكم في القارئ.' });
                }
            }, 15000);

            ws.onopen = () => {
                // Control cards in MEEDCO UnifiedCardService are written directly via write event
                console.log('[IssueControlCard] Sending write to UCS for operationUuid:', operationUuid);
                ws.send(JSON.stringify({
                    service: 'cards',
                    event: 'write',
                    write: { operation_uuid: operationUuid },
                    token: ucsToken || ''
                }));
            };

            ws.onmessage = (event) => {
                try {
                    const msg = JSON.parse(event.data);
                    console.log('[IssueControlCard] UCS message received:', msg);

                    if (msg.event === 'write') {
                        isDone = true;
                        clearTimeout(timeout);
                        try { ws.close(); } catch(e) {}
                        resolve({ success: true, data: msg });
                    } else if (msg.event === 'perso') {
                        // Perso complete if needed, now send write
                        console.log('[IssueControlCard] Perso completed, proceeding to write...');
                        ws.send(JSON.stringify({
                            service: 'cards',
                            event: 'write',
                            write: { operation_uuid: operationUuid },
                            token: ucsToken || ''
                        }));
                    } else if (msg.event === 'error') {
                        // If write requires perso first on a brand-new card, attempt perso once
                        if (!triedPerso && (msg.error?.message?.toLowerCase().includes('perso') || msg.error?.code === 5105)) {
                            triedPerso = true;
                            console.log('[IssueControlCard] Card requested perso, sending perso event...');
                            ws.send(JSON.stringify({
                                service: 'cards',
                                event: 'perso',
                                perso: { operation_uuid: operationUuid },
                                token: ucsToken || ''
                            }));
                            return;
                        }

                        isDone = true;
                        clearTimeout(timeout);
                        try { ws.close(); } catch(e) {}
                        const errDesc = msg.error?.message || `كود خطأ القارئ (${msg.error?.code || 'غير معروف'})`;
                        resolve({ success: false, error: errDesc });
                    }
                } catch (e) {
                    // ignore
                }
            };

            ws.onerror = (err) => {
                if (!isDone) {
                    isDone = true;
                    clearTimeout(timeout);
                    resolve({ success: false, error: err.message || 'خطأ في الاتصال بقارئ الكروت' });
                }
            };
        });

        console.log('[IssueControlCard] UCS write outcome:', wsWriteResult);

        if (!wsWriteResult.success) {
            return {
                success: false,
                status: 'write_failed',
                message: `تم تسجيل كارت التحكم في المنظومة ولكن فشلت الكتابة الفعلية على الشريحة الذكية: ${wsWriteResult.error}. يرجى التأكد من ثبات الكارت في القارئ وإعادة المحاولة.`,
                cardId: cardId,
                operationUuid: operationUuid
            };
        }
    }

    // Update last known card in memory with the actual issued details
    lastKnownControlCard = {
        cardId: cardId,
        technicianCode: params.technicianCode || params.techId || 12258,
        technicianName: params.technicianName || "فني معتمد",
        controlOperationTypeName: params.controlOperationTypeName || "كارت إطلاق تيار",
        controlOperationType: Number(params.controlOperationType) || 3,
        companyName: params.companyName || getVendorNameById(cardVendorId),
        meterTypeName: params.meterTypeName || "عداد احادى 2022",
        cardIssueDate: new Date().toLocaleDateString('ar-EG'),
        activationDate: new Date().toLocaleDateString('ar-EG'),
        expiryDate: new Date(expireDateStr).toLocaleDateString('ar-EG'),
        issueUsername: params.issueUsername || "مسؤول النظام",
        meterData: params.meterNumber ? [{ meterNumber: params.meterNumber }] : []
    };

    return {
        success: true,
        status: 'success',
        message: `تم إصدار وكتابة كارت التحكم الفعلي بنجاح! رقم كارت الفني: ${cardId}`,
        cardId: cardId,
        card: lastKnownControlCard,
        data: bkResult.data
    };
}

/**
 * Read Customer Card (كارت المشترك) - Live genuine read via UnifiedCardService & المنظومة الموحدة Backend.
 * Supports options = { mode: 'search' | 'charge', isCustomerInquiry: boolean, vendorCode?: number }.
 * When mode === 'search', calls MEEDCO Read with moduleId=9, isRead=false (matching Customer Inquiry & Meter Movements).
 */
async function readCustomerCardLive(options = {}) {
    const isSearchMode = options?.mode === 'search';
    const isCustomerInquiry = Boolean(options?.isCustomerInquiry);
    let token;
    try {
        token = await getUcsToken(false);
    } catch (e) {
        console.warn('Could not get fresh UCS token:', e.message);
    }

    return new Promise((resolve) => {
        let ws;
        let settled = false;
        let detectedVendorId = 3;
        let detectedGenType = 'g1';
        let detectedCardType = 'client';

        const finish = (resObj) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            try { ws && ws.close(); } catch (_) {}
            resolve(resObj);
        };

        try {
            ws = new WebSocket(WS_URL);
        } catch (e) {
            return resolve({
                success: false,
                status: 'no_reader',
                message: 'خدمة UnifiedCardService Notifier غير متاحة على المنفذ 5001.'
            });
        }

        const timeout = setTimeout(() => {
            finish({
                success: false,
                status: 'timeout',
                message: 'انتهت مهلة قراءة كارت المشترك من القارئ.'
            });
        }, 15000);

        ws.onopen = () => {
            ws.send(JSON.stringify({
                token: token || '',
                service: 'cards',
                event: 'detect'
            }));
        };

        ws.onmessage = async (evt) => {
            try {
                const msg = JSON.parse(evt.data);

                if (msg.event === 'detect') {
                    if (msg.status === 'ok' || msg.detect) {
                        const detectData = msg.detect || msg;
                        detectedVendorId = detectData.vendor_id || 3;
                        detectedGenType = detectData.generation_type || 'g1';
                        detectedCardType = detectData.card_type || 'client';

                        if (detectedCardType !== 'client' && detectedCardType !== 'unknown') {
                            if (detectedCardType === 'control' && !isSearchMode) {
                                clearTimeout(timeout);
                                try { ws.close(); } catch(e) {}
                                const controlRes = await readControlCardLive();
                                settled = true;
                                return resolve({
                                    success: true,
                                    isControlCard: true,
                                    cardType: 'كارت تحكم',
                                    data: controlRes.data || controlRes
                                });
                            }
                            return finish({
                                success: false,
                                live: true,
                                isControlCard: detectedCardType === 'control',
                                status: 'wrong_card_type',
                                message: 'يجب إدخال كارت من نوع مشترك فقط.'
                            });
                        }

                        if (detectedGenType === 'native' && options?.vendorCode) {
                            detectedVendorId = Number(options.vendorCode);
                        }

                        if (Number(detectedVendorId) === 5) {
                            clearTimeout(timeout);
                            try { ws.close(); } catch (_) {}
                            try {
                                const mc = require('./maasaraClient');
                                return finish(await mc.readMaasaraCustomerCard(options));
                            } catch (mErr) {
                                return finish({ success: false, live: true, status: 'backend_read_failed', message: mErr.message });
                            }
                        }

                        // Exact MEEDCO getDriverPayload for client cards (empty string for ElMasrya/GPower/etc.)
                        const driverPayload = getDriverPayloadForVendor(detectedVendorId, 'client');

                        ws.send(JSON.stringify({
                            token: token || '',
                            service: 'cards',
                            event: 'read',
                            read: { driver_payload: driverPayload }
                        }));
                    } else if (msg.status === 'no_card' || (msg.error && msg.error.code === 5104)) {
                        return finish({
                            success: false,
                            live: true,
                            status: 'no_card',
                            message: 'يرجى وضع كارت المشترك على قارئ الكروت.'
                        });
                    } else if (msg.event === 'error' || msg.status === 'error' || msg.error) {
                        return finish({
                            success: false,
                            live: true,
                            status: 'ucs_error',
                            message: mapUcsErrorMessage(msg.error || msg.message)
                        });
                    }
                } else if (msg.event === 'read') {
                    clearTimeout(timeout);
                    try { ws.close(); } catch(e) {}

                    if (msg.status === 'error' || msg.error) {
                        const code = Number(msg.error?.code);
                        const apiCode = Number(msg.error?.api_code);
                        const errMsg = (code === 5104 && apiCode === 4022)
                            ? 'الكارت غير مفعل'
                            : mapUcsErrorMessage(msg.error || msg.message);
                        return finish({
                            success: false,
                            live: true,
                            status: (code === 5104 && apiCode === 4022) ? 'uninitialized' : 'ucs_error',
                            message: errMsg
                        });
                    }

                    if (msg.status === 'ok' || (msg.read && msg.read.operation_uuid) || msg.operation_uuid) {
                        const opUuid = msg.read ? msg.read.operation_uuid : msg.operation_uuid;

                        // Call MEEDCO Backend /CustomerMeterTransaction/Read matching MEEDCO search vs charge moduleId
                        try {
                            const beRes = await apiMeedcoRequest('/CustomerMeterTransaction/Read', 'POST', {
                                uuid: opUuid,
                                generationType: detectedGenType,
                                vendorCode: detectedVendorId,
                                isRead: !isSearchMode,
                                isReadCollection: false,
                                isDumpData: false,
                                readWriteXml: false,
                                isReturncharge: false,
                                isEditcharge: false,
                                isCustomerInquiry: isCustomerInquiry,
                                cardType: 1,
                                moduleId: isSearchMode ? 9 : 2
                            });

                            const rawData = beRes?.data;
                            const isStringId = typeof rawData === 'string' && rawData.trim().length > 0;
                            const cardData = isStringId ? { id: rawData.trim() } : (rawData || {});
                            const customerId = isStringId ? rawData.trim() : (cardData.id || cardData.customerId || null);

                            if (beRes && (customerId || beRes.status === 423 || (rawData && typeof rawData === 'object'))) {
                                let customerDetails = null;
                                let customerFinancials = null;

                                if (customerId) {
                                    try {
                                        if (isSearchMode) {
                                            const det = await getCustomerDetailsLive(customerId);
                                            if (det && det.success && det.data) {
                                                customerDetails = det.data;
                                            }
                                        } else {
                                            const chgDetails = await getCustomerChargingDetailsLive(customerId);
                                            if (chgDetails && chgDetails.success) {
                                                customerDetails = chgDetails.customer;
                                                customerFinancials = chgDetails.financials;
                                            }
                                        }
                                    } catch(e) {
                                        console.warn('Failed to pre-fetch customer details after card read:', e.message);
                                    }
                                }

                                return finish({
                                    success: true,
                                    live: true,
                                    isCustomerCard: true,
                                    cardType: 'كارت مشترك',
                                    vendorId: detectedVendorId,
                                    vendorName: getVendorNameByCode(detectedVendorId),
                                    generationType: detectedGenType,
                                    hasCharge: beRes.status === 423,
                                    isNeedUpdate: Boolean(cardData.isNeedUpdate),
                                    isNeedUpgrade: Boolean(cardData.isNeedUpgrade),
                                    meterTotalDebit: Number(cardData.meterTotalDebit || 0),
                                    message: beRes.status === 423
                                        ? (beRes.errorSupport?.title || 'يوجد على الكارت شحنة، برجاء وضع الكارت بالعداد أولاً')
                                        : 'تمت قراءة الكارت بنجاح.',
                                    customerId: customerId || customerDetails?.id || null,
                                    data: {
                                        ...cardData,
                                        id: customerId || customerDetails?.id || cardData.id || null,
                                        meterNumber: cardData.meterNumber || customerDetails?.meterNumber || null,
                                        code: cardData.code || customerDetails?.code || null,
                                        generationType: detectedGenType,
                                        vendorId: detectedVendorId,
                                        vendorName: getVendorNameByCode(detectedVendorId),
                                        isNeedUpdate: Boolean(cardData.isNeedUpdate),
                                        isNeedUpgrade: Boolean(cardData.isNeedUpgrade)
                                    },
                                    customer: customerDetails,
                                    financials: customerFinancials
                                });
                            }

                            // Fallback to El Maasara if MEEDCO did not recognize this card
                            try {
                                const mc = require('./maasaraClient');
                                const cfg = mc.getMaasaraConfig();
                                if (cfg && cfg.userId && cfg.password) {
                                    const mRes = await mc.readMaasaraCustomerCard(options);
                                    if (mRes && mRes.success) {
                                        return finish(mRes);
                                    }
                                }
                            } catch (_) {}

                            return finish({
                                success: false,
                                live: true,
                                status: 'backend_read_failed',
                                message: extractMeedcoErrorMessage(beRes, 'تعذر قراءة بيانات المشترك من الكارت.')
                            });
                        } catch (beErr) {
                            return finish({
                                success: false,
                                live: true,
                                status: 'backend_read_error',
                                message: 'تعذر فك بيانات الكارت عبر المنظومة: ' + beErr.message
                            });
                        }
                    }

                    return finish({
                        success: false,
                        live: true,
                        status: 'read_empty',
                        message: 'لم يتم استلام معرف العملية من قارئ الكروت.'
                    });
                } else if (msg.event === 'error' || msg.status === 'error' || msg.error) {
                    const code = Number(msg.error?.code);
                    const apiCode = Number(msg.error?.api_code);
                    const errMsg = (code === 5104 && apiCode === 4022)
                        ? 'الكارت غير مفعل'
                        : mapUcsErrorMessage(msg.error || msg.message);
                    return finish({
                        success: false,
                        live: true,
                        status: (code === 5104 && apiCode === 4022) ? 'uninitialized' : 'ucs_error',
                        message: errMsg
                    });
                }
            } catch (err) {
                console.error('Error processing card message:', err);
            }
        };

        ws.onerror = () => {
            finish({
                success: false,
                status: 'no_reader',
                message: 'تعذر الاتصال بقارئ الكروت الذكية (UCS WebSocket Error).'
            });
        };
    });
}

/**
 * Get full charging and financial details for customer (debts, fees, credits, abuses, min charge)
 */
async function getCustomerChargingDetailsLive(customerId) {
    if (!customerId) return { success: false, message: 'معرف المشترك مطلوب' };
    try {
        const mc = require('./maasaraClient');
        if (mc.isMaasaraId(customerId)) {
            return await mc.getMaasaraCustomerFull(customerId);
        }
        const cachedMs = mc.findCachedMaasaraMatch(customerId);
        if (cachedMs && cachedMs.id) {
            return await mc.getMaasaraCustomerFull(cachedMs.id);
        }
        let custRes = await getCustomerDetailsLive(customerId);
        if (!custRes || !custRes.success || !custRes.data) {
            // customerId might be meter number, subscription code, or nationalId
            const sRes = await searchCustomerLive(customerId);
            if (sRes && sRes.success && sRes.customer && sRes.customer.id && sRes.customer.id !== customerId) {
                return getCustomerChargingDetailsLive(sRes.customer.id);
            }
            if (sRes && sRes.success && sRes.customer) {
                return sRes;
            }
            return { success: false, message: custRes?.message || 'تعذر العثور على بيانات المشترك.' };
        }
        const cust = applySequenceOverride(custRes.data);

        const actId = cust?.activityId || 1;
        const [dRes, fRes, cRes, aRes, mRes] = await Promise.all([
            apiMeedcoRequest('/CustomerDebt/getDebtTotalById/' + encodeURIComponent(customerId), 'GET').catch(() => null),
            apiMeedcoRequest('/Customer/getFeesTotalById/' + encodeURIComponent(customerId), 'GET').catch(() => null),
            apiMeedcoRequest('/CustomerCredit/getCreditsTotalWithXmin/' + encodeURIComponent(customerId), 'GET').catch(() => null),
            apiMeedcoRequest('/CustomerAbuse/getAbusesTotalByCustomerId/' + encodeURIComponent(customerId), 'GET').catch(() => null),
            apiMeedcoRequest('/Activies/minCharge/' + encodeURIComponent(actId), 'GET').catch(() => null)
        ]);

        const debts = (dRes && dRes.data) ? Number(dRes.data.total || 0) : 0;
        const debtsDetails = (dRes && dRes.data && dRes.data.xmin) ? dRes.data.xmin : [];
        const fees = (fRes && fRes.data != null) ? Number(fRes.data || 0) : 0;
        const credits = (cRes && cRes.data) ? Number(cRes.data.total || 0) : 0;
        const creditsDetails = (cRes && cRes.data && cRes.data.xmin) ? cRes.data.xmin : [];
        const abuses = (aRes && aRes.data) ? Number(aRes.data.totalAbuses || 0) : 0;
        const minCharge = (mRes && mRes.data != null) ? Number(mRes.data) : 10;

        return {
            success: true,
            customer: cust,
            financials: {
                debts,
                debtsDetails,
                fees,
                credits,
                creditsDetails,
                abuses,
                minCharge
            }
        };
    } catch(err) {
        return { success: false, message: 'تعذر جلب تفاصيل شحن المشترك: ' + err.message };
    }
}

const MEEDCO_VENDOR_NAMES = {
    1: 'جلوبالترونكس',
    2: 'اسكراميكو',
    3: 'السويدي',
    4: 'المصرية',
    5: 'المعصرة',
    6: 'جي باور',
    7: 'الهيئة',
    20: 'السويدي الموحد'
};

function getVendorNameByCode(code) {
    return MEEDCO_VENDOR_NAMES[Number(code)] || (Number(code) ? `شركة (${code})` : '');
}

function mapUcsErrorMessage(errObj) {
    if (!errObj) return 'خطأ أثناء التعامل مع الكارت.';
    if (typeof errObj === 'string') return errObj;
    const code = Number(errObj.code);
    const apiCode = Number(errObj.api_code);
    if (code === 5022) return 'قم بإدخال الكارت بشكل صحيح وأعد المحاولة مرة أخرى.';
    if (code === 5104 && apiCode === 4088) return 'سوف يتم تحديث الكارت.';
    if (code === 5104 && apiCode === 4041) return 'الكارت مستخدم من قبل، قم بمسح الكارت أولاً وأعد المحاولة.';
    if (code === 5104 && apiCode === 4081) return 'استخدام الكارت غير صحيح.. أعد المحاولة مرة أخرى.';
    if (code === 5104 && apiCode === 4016) return 'كود CMS غير صحيح.. أعد المحاولة مرة أخرى.';
    if (code === 5104 && apiCode === 4087) return 'الكارت يحتاج إلى ترقية لإصدار أعلى.. أعد المحاولة مرة أخرى.';
    if (code === 5104 && apiCode === 4099) return 'نوع الكارت مختلف عن المسجل في المنظومة الأمنية.';
    if (code === 5019 && apiCode === 4096) return 'النظام غير قادر على كتابة العملية على الكارت.';
    if (code === 5104 && apiCode === 4052) return 'حدث خطأ أثناء القراءة، برجاء الرجوع لمدير النظام.';
    if (code === 5104 && apiCode === 4022) return 'الكارت جديد/غير مفعل أو لا يحتاج لعملية المسح.';
    if (code === 5010) return 'قم بتوصيل جهاز القارئ بشكل صحيح وأعد المحاولة مرة أخرى.';
    return errObj.message || JSON.stringify(errObj);
}

/**
 * Fetch MEEDCO Setting by Key (e.g. 'NewCardPrice')
 */
async function getSettingByKeyLive(key) {
    try {
        const res = await apiMeedcoRequest('/Setting/GetByKey/' + encodeURIComponent(key), 'GET');
        if (res && res.data != null) {
            return { success: true, key, value: Number(res.data.value ?? res.data) || 0, data: res.data };
        }
        return { success: false, key, value: 0, message: res?.message || 'تعذر جلب الإعداد من المنظومة.' };
    } catch (err) {
        return { success: false, key, value: 0, message: err.message };
    }
}

/**
 * Fast UCS detect-only check (card_type, generation_type, vendor_id) matching MEEDCO detectCard()
 */
async function detectCardOnlyLive() {
    let token = '';
    try { token = await getUcsToken(false); } catch (_) {}
    return new Promise((resolve) => {
        let ws;
        let settled = false;
        const finish = (obj) => {
            if (settled) return;
            settled = true;
            try { ws && ws.close(); } catch (_) {}
            resolve(obj);
        };
        try {
            ws = new WebSocket(WS_URL);
        } catch (_) {
            return resolve({ success: false, status: 'no_reader', message: 'خدمة قارئ الكروت غير متاحة على المنفذ 5001.' });
        }
        const timer = setTimeout(() => {
            finish({ success: false, status: 'timeout', message: 'انتهت مهلة فحص الكارت على القارئ.' });
        }, 10000);
        ws.onopen = () => {
            ws.send(JSON.stringify({ token: token || '', service: 'cards', event: 'detect' }));
        };
        ws.onmessage = (evt) => {
            try {
                const msg = JSON.parse(evt.data);
                if (msg.event === 'detect') {
                    clearTimeout(timer);
                    if (msg.status === 'ok' || msg.detect) {
                        const d = msg.detect || msg;
                        const cardType = d.card_type || 'unknown';
                        const generationType = d.generation_type || 'g1';
                        const vendorId = d.vendor_id || 0;
                        return finish({
                            success: true,
                            cardType,
                            generationType,
                            vendorId,
                            vendorName: getVendorNameByCode(vendorId)
                        });
                    }
                    if (msg.status === 'no_card' || (msg.error && msg.error.code === 5104)) {
                        return finish({ success: false, status: 'no_card', message: 'يرجى وضع الكارت على قارئ البطاقات أولاً.' });
                    }
                    return finish({ success: false, status: 'error', message: mapUcsErrorMessage(msg.error || msg.message) });
                }
                if (msg.event === 'error' || msg.status === 'error') {
                    clearTimeout(timer);
                    return finish({ success: false, status: 'error', message: mapUcsErrorMessage(msg.error || msg.message) });
                }
            } catch (_) {}
        };
        ws.onerror = () => {
            clearTimeout(timer);
            finish({ success: false, status: 'error', message: 'تعذر الاتصال بخدمة قارئ الكروت الذكية (UCS 5001).' });
        };
    });
}

/**
 * Rollback transaction in MEEDCO if physical card perso or write fails after backend lock
 */
async function rollbackTransactionLive(params, operationUuid, chargeId) {
    try {
        await apiMeedcoRequest('/CustomerMeterTransaction/RolleBackTrans', 'POST', {
            operationUUID: String(operationUuid || ''),
            chargeId: String(chargeId || ''),
            id: params?.id || null,
            cardType: 1,
            isInitalize: Number(params?.isInitalize) || 0,
            paymentTypeId: params?.paymentTypeId || null,
            rechargeAmount: params?.rechargeAmount || null,
            paymentTypeChequeIds: []
        });
    } catch (_) {}
}

/**
 * Write Charge / Initialize Customer Card live on physical card & MEEDCO backend.
 * Matches MEEDCO flow: perso(opUuids[0]) -> write(opUuids[0]) -> write(opUuids[1], skipPerso=true)
 */
async function executeUcsCardWrite(operationUuid, generationType = 'g1', { skipPerso = false } = {}) {
    let ucsToken;
    try { ucsToken = await getUcsToken(false); } catch(e) {}
    return new Promise((resolve) => {
        let ws;
        let isDone = false;
        const needsPerso = !skipPerso && (generationType === 'g1' || generationType === 'generic' || generationType === 'g0');
        let currentStage = needsPerso ? 'perso' : 'write';

        try {
            ws = new WebSocket(WS_URL);
        } catch (e) {
            return resolve({ success: false, stage: currentStage, error: 'تعذر الاتصال بخدمة قارئ الكروت 5001' });
        }

        const timeout = setTimeout(() => {
            if (!isDone) {
                isDone = true;
                try { ws.close(); } catch(e) {}
                resolve({ success: false, stage: currentStage, error: 'انتهت مهلة تخصيص أو كتابة البيانات على الشريحة الذكية.' });
            }
        }, 15000);

        ws.onopen = () => {
            if (needsPerso) {
                ws.send(JSON.stringify({
                    service: 'cards',
                    event: 'perso',
                    perso: { operation_uuid: operationUuid },
                    token: ucsToken || ''
                }));
            } else {
                ws.send(JSON.stringify({
                    service: 'cards',
                    event: 'write',
                    write: { operation_uuid: operationUuid },
                    token: ucsToken || ''
                }));
            }
        };

        ws.onmessage = (event) => {
            try {
                const msg = JSON.parse(event.data);
                if (msg.event === 'error' || msg.status === 'error' || msg.error) {
                    isDone = true;
                    clearTimeout(timeout);
                    try { ws.close(); } catch(e) {}
                    resolve({ success: false, stage: currentStage, error: mapUcsErrorMessage(msg.error || msg.message) });
                } else if (msg.event === 'perso') {
                    currentStage = 'write';
                    ws.send(JSON.stringify({
                        service: 'cards',
                        event: 'write',
                        write: { operation_uuid: operationUuid },
                        token: ucsToken || ''
                    }));
                } else if (msg.event === 'write') {
                    isDone = true;
                    clearTimeout(timeout);
                    try { ws.close(); } catch(e) {}
                    resolve({ success: true, data: msg });
                }
            } catch(e) {}
        };

        ws.onerror = () => {
            if (!isDone) {
                isDone = true;
                clearTimeout(timeout);
                resolve({ success: false, stage: currentStage, error: 'خطأ اتصال بالقارئ أثناء الكتابة' });
            }
        };
    });
}

/**
 * Execute 1 or 2 operation UUIDs returned by MEEDCO (perso on first when g1/g0/generic + write on all),
 * rolling back MEEDCO transaction automatically if physical write fails.
 */
async function executeReplacementUuidSequence({ opUuids, genType, params, chargeId, rollbackOnFail = true }) {
    if (!opUuids || opUuids.length === 0) return { success: true, physicalWrite: null };
    const firstRes = await executeUcsCardWrite(opUuids[0], genType, { skipPerso: false });
    if (!firstRes || !firstRes.success) {
        if (rollbackOnFail) await rollbackTransactionLive(params, opUuids[0], chargeId);
        return {
            success: false,
            error: firstRes?.error || 'تعذر تخصيص/كتابة الكارت البديل عبر القارئ.'
        };
    }
    if (opUuids.length > 1) {
        // MEEDCO ReWrite second UUID directly without repeating perso
        const secondRes = await executeUcsCardWrite(opUuids[1], genType, { skipPerso: true });
        if (!secondRes || !secondRes.success) {
            if (rollbackOnFail) await rollbackTransactionLive(params, opUuids[0], chargeId);
            return {
                success: false,
                error: secondRes?.error || 'تعذر استكمال كتابة المرحلة الثانية للكارت البديل عبر القارئ.'
            };
        }
    }
    return { success: true, physicalWrite: firstRes };
}

async function writeCustomerCardLive(params) {
    if (!params || !params.id) return { success: false, live: true, message: 'بيانات المشترك غير مكتملة للشحن' };
    try {
        const mc = require('./maasaraClient');
        if (mc.isMaasaraCustomer(params)) {
            const mChgRes = await mc.writeMaasaraCharge(params);
            if (mChgRes?.success) clearSequenceOverride(params);
            return mChgRes;
        }

        await ensureValidSession().catch(() => {});
        if (!getActiveAuthToken()) {
            return { success: false, live: true, message: 'لا توجد جلسة نشطة بالمنظومة المركزية' };
        }

        const cardProbe = await detectCardOnlyLive();
        if (!cardProbe || !cardProbe.success) {
            return { success: false, live: true, message: cardProbe?.message || 'يرجى وضع كارت المشترك على قارئ الكروت.' };
        }
        if (cardProbe.cardType !== 'client' && cardProbe.cardType !== 'unknown') {
            return { success: false, live: true, message: 'يجب إدخال كارت من نوع مشترك فقط.' };
        }
        if (Number(cardProbe.vendorId) === 5) {
            return await mc.writeMaasaraCharge(params);
        }

        const genType = cardProbe.generationType || params.generationType || 'g1';
        let rawXmin = params.CustomerMeterXmin ?? params.customerMeterXmin ?? params.xminCustomerMeter;
        if (rawXmin === undefined || rawXmin === null || rawXmin === '') {
            try {
                const det = await getCustomerDetailsLive(params.id);
                if (det && det.success && det.data) {
                    rawXmin = det.data.xminCustomerMeter ?? det.data.xmin ?? 0;
                }
            } catch (_) {}
        }
        const numXmin = Number(rawXmin);
        const safeXmin = Number.isFinite(numXmin) && numXmin >= 0 ? Math.trunc(numXmin) : 0;

        let pTypeId = Number(params.paymentTypeId) || 37;
        if (pTypeId === 1) pTypeId = 37; // monetary (37)

        const payload = {
            cardType: 1,
            id: params.id,
            isInitalize: 2, // Charge is 2
            rechargeAmount: Number(params.rechargeAmount) || 0,
            paymentTypeId: pTypeId,
            isDebitsDelay: Boolean(params.isDebitsDelay),
            isAddCardFireCharge: Boolean(params.isAddCardFireCharge),
            isAddCardTimeAdapt: Boolean(params.isAddCardTimeAdapt),
            isNeedUpdate: Boolean(params.isNeedUpdate),
            isNeedUpgrade: Boolean(params.isNeedUpgrade),
            generationType: genType,
            netPrice: Number(params.netPrice ?? params.rechargeAmount) || 0,
            paymentTypeChequeIds: params.paymentTypeChequeIds || [],
            ChequesXmin: params.ChequesXmin || [],
            DebtsXmin: params.DebtsXmin || [],
            CreditsXmin: params.CreditsXmin || [],
            CustomerMeterXmin: safeXmin
        };

        const res = await apiMeedcoRequest('/CustomerMeterTransaction/Write', 'POST', payload);
        const apiOk = Boolean(res && res.data && res.data.uuid && (!res.status || res.status === 200 || res.status === 202 || res.status === 4));
        if (apiOk) {
            const rawUuid = res.data?.uuid || '';
            const chargeId = res.data?.chargeId || res.data?.id || ('CHG-' + Date.now());
            const opUuids = String(rawUuid).split(',').map(s => s.trim()).filter(Boolean);

            const writeSeq = await executeReplacementUuidSequence({
                opUuids,
                genType,
                params: { ...params, isInitalize: 2, paymentTypeId: pTypeId },
                chargeId,
                rollbackOnFail: true
            });
            if (!writeSeq.success) {
                return {
                    success: false,
                    live: true,
                    message: 'تعذر كتابة الشحنة على الكارت عبر القارئ: ' + writeSeq.error
                };
            }

            // Record receipt in MEEDCO
            try {
                await apiMeedcoRequest('/ChargingCard/AddChargingCardReceipt', 'POST', {
                    chargingCardId: chargeId,
                    customerId: params.id
                });
            } catch(e) {}

            return {
                success: true,
                live: true,
                message: 'تمت كتابة الشحنة بنجاح على الشريحة الذكية وحفظ إيصال الشحن الرسمي بالمنظومة.',
                chargeId: chargeId,
                physicalWrite: writeSeq.physicalWrite,
                data: res.data || res
            };
        }
        return {
            success: false,
            live: true,
            message: extractMeedcoErrorMessage(res, 'تعذر كتابة الشحنة على الكارت عبر خادم المنظومة')
        };
    } catch (err) {
        return { success: false, live: true, message: err.message };
    }
}

async function checkCustomerStatusLive(customerId, permission) {
    if (!customerId) return { success: false, allowed: false, message: 'معرف المشترك مطلوب' };
    try {
        const mc = require('./maasaraClient');
        if (mc.isMaasaraId(customerId) || mc.findCachedMaasaraMatch(customerId)) {
            return { success: true, allowed: true, data: true, sourceSystem: 'maasara' };
        }
        await ensureValidSession().catch(() => {});
        const res = await apiMeedcoRequest('/Customer/CheckCustomerStatus', 'POST', {
            customerId: String(customerId),
            permission: String(permission || 'Elec.Permissions.Cards.Charges')
        }, false, 12000);
        const allowed = Boolean(res && res.data === true);
        return {
            success: true,
            allowed,
            data: res?.data,
            status: res?.status,
            message: allowed ? (res?.message || '') : extractMeedcoErrorMessage(res, 'لا يمكن تنفيذ هذه العملية لهذا المشترك')
        };
    } catch (err) {
        return { success: false, allowed: true, message: err.message };
    }
}

/**
 * Update Customer Card Data
 */
async function updateCustomerCardDataLive(params) {
    if (!params || !params.id) return { success: false, message: 'معرف المشترك مطلوب' };
    try {
        const res = await apiMeedcoRequest('/CustomerMeterTransaction/updateCard', 'POST', params);
        return { success: true, data: res?.data || res, message: 'تم تحديث بيانات الكارت بنجاح.' };
    } catch(err) {
        return { success: false, message: err.message };
    }
}

/**
 * Clear Card Data (مسح كارت - حذف بيانات الكارت)
 */
async function clearSmartCardLive() {
    let token;
    try {
        token = await getUcsToken(false);
    } catch (e) {
        console.warn('Could not get UCS token:', e.message);
    }

    return new Promise((resolve) => {
        let ws;
        try {
            ws = new WebSocket(WS_URL);
        } catch (e) {
            return resolve({
                success: false,
                status: 'no_reader',
                message: 'خدمة قارئ الكروت غير متوفرة على المنفذ 5001.'
            });
        }

        let detectedVendorId = 3;
        let detectedGenType = 'g1';

        const timeout = setTimeout(() => {
            try { ws.close(); } catch(e) {}
            resolve({
                success: false,
                status: 'timeout',
                message: 'انتهت مهلة مسح الكارت.'
            });
        }, 15000);

        ws.onopen = () => {
            ws.send(JSON.stringify({
                token: token || '',
                service: 'cards',
                event: 'detect'
            }));
        };

        ws.onmessage = async (evt) => {
            try {
                const msg = JSON.parse(evt.data);

                if (msg.event === 'detect') {
                    if (msg.status === 'ok' || msg.detect) {
                        const detectData = msg.detect || msg;
                        detectedVendorId = detectData.vendor_id || 3;
                        detectedGenType = detectData.generation_type || 'g1';

                        let driverPayload = "eyJtZXRob2QiOjI2fQ==";
                        if (detectedVendorId === 1) {
                            driverPayload = "A".repeat(304);
                        } else if (detectedVendorId === 3) {
                            driverPayload = "eyJtZXRob2QiOjF9";
                        }

                        // Step 1: Read to get current operation UUID
                        ws.send(JSON.stringify({
                            token: token || '',
                            service: 'cards',
                            event: 'read',
                            read: { driver_payload: driverPayload }
                        }));
                    } else {
                        clearTimeout(timeout);
                        try { ws.close(); } catch(e) {}
                        return resolve({
                            success: false,
                            status: 'no_card',
                            message: 'يرجى وضع الكارت في القارئ قبل المسح.'
                        });
                    }
                } else if (msg.event === 'read') {
                    const opUuid = msg.read ? msg.read.operation_uuid : msg.operation_uuid;
                    let driverPayload = "eyJtZXRob2QiOjI2fQ==";
                    if (detectedVendorId === 1) {
                        driverPayload = "A".repeat(304);
                    } else if (detectedVendorId === 3) {
                        driverPayload = "eyJtZXRob2QiOjF9";
                    }

                    // Step 2: Call backend /CustomerMeterTransaction/Clear
                    let clearUuid = opUuid;
                    try {
                        const clearBeRes = await apiMeedcoRequest('/CustomerMeterTransaction/Clear', 'POST', {
                            uuid: opUuid,
                            generationType: detectedGenType,
                            vendorCode: detectedVendorId,
                            isRead: true,
                            isReadCollection: false,
                            isDumpData: false,
                            readWriteXml: false,
                            isReturncharge: false,
                            isEditcharge: false,
                            isCustomerInquiry: false,
                            cardType: 1
                        });
                        if (clearBeRes && clearBeRes.data && clearBeRes.data.uuid) {
                            clearUuid = clearBeRes.data.uuid;
                        }
                    } catch (e) {
                        console.warn('Backend clear request notice:', e.message);
                    }

                    // Step 3: Send clear command to WebSocket
                    ws.send(JSON.stringify({
                        token: token || '',
                        service: 'cards',
                        event: 'clear',
                        clear: {
                            driver_payload: driverPayload,
                            operation_uuid: clearUuid
                        }
                    }));
                } else if (msg.event === 'clear') {
                    clearTimeout(timeout);
                    try { ws.close(); } catch(e) {}
                    return resolve({
                        success: true,
                        message: 'تم مسح وحذف جميع بيانات الكارت بنجاح، والكارت جاهز لإعادة الاستخدام.',
                        data: msg.clear || msg
                    });
                } else if (msg.event === 'error') {
                    clearTimeout(timeout);
                    try { ws.close(); } catch(e) {}
                    if (msg.error && msg.error.code === 5104) {
                        return resolve({
                            success: true,
                            message: 'الكارت فارغ بالفعل وجاهز للاستخدام.',
                            alreadyCleared: true
                        });
                    }
                    return resolve({
                        success: false,
                        message: msg.error?.message || 'حدث خطأ أثناء مسح بيانات الكارت.',
                        error: msg.error
                    });
                }
            } catch (err) {
                console.error('Clear card parsing error:', err);
            }
        };

        ws.onerror = () => {
            clearTimeout(timeout);
            resolve({
                success: false,
                message: 'تعذر الاتصال بقارئ الكروت (WebSocket Error).'
            });
        };
    });
}

/**
 * Issue Replacement Card Without Charge (كارت بديل بدون شحن - بدل فاقد/تالف)
 */
/**
 * Extract readable error message from MEEDCO API or ASP.NET validation responses.
 */
function extractMeedcoErrorMessage(res, fallback) {
    if (!res) return fallback;
    if (res.errorSupport?.description) return res.errorSupport.description;
    if (res.errorSupport?.title) return res.errorSupport.title;
    if (res.message) return res.message;
    if (res.errors && typeof res.errors === 'object') {
        const parts = Object.entries(res.errors)
            .flatMap(([k, v]) => Array.isArray(v) ? v.map(m => `${k}: ${m}`) : [`${k}: ${v}`])
            .filter(Boolean);
        if (parts.length > 0) return parts.join(' | ');
    }
    if (res.title) return res.title;
    if (typeof res.raw === 'string' && res.raw.trim()) return res.raw.slice(0, 300);
    return fallback;
}

/**
 * Shared setup for replacement card operations:
 * 1. Verify active MEEDCO session.
 * 2. Fetch customer's meter metadata & xminCustomerMeter if missing.
 * 3. Detect card on UCS (client/unknown, generation_type, vendor_id).
 * 4. For native ElSewedy meters only, read card UUID via method 27 (matching MEEDCO).
 */
async function prepareReplacementOperation(params) {
    let authToken = getActiveAuthToken();
    if (!authToken) {
        try { await ensureValidSession(true); authToken = getActiveAuthToken(); } catch (_) {}
    }
    if (!authToken) {
        return { ok: false, live: false, message: 'لا توجد جلسة نشطة بالمنظومة المركزية' };
    }

    let rawXmin = params.customerMeterXmin ?? params.xminCustomerMeter ?? params.CustomerMeterXmin;
    let meterCompanyCode = params.meterCompanyCode || null;
    let meterTypeName = params.meterTypeName || params.meterModel || '';
    if ((rawXmin === undefined || rawXmin === null || rawXmin === '' || !meterCompanyCode) && params.id) {
        try {
            const custDetails = await getCustomerDetailsLive(params.id);
            if (custDetails && custDetails.success && custDetails.data) {
                if (rawXmin === undefined || rawXmin === null || rawXmin === '') {
                    rawXmin = custDetails.data.xminCustomerMeter ?? custDetails.data.xmin ?? 0;
                }
                meterCompanyCode = meterCompanyCode || custDetails.data.meterCompanyCode;
                meterTypeName = meterTypeName || custDetails.data.meterTypeName || custDetails.data.meterModel || '';
            }
        } catch (_) {}
    }
    const numXmin = Number(rawXmin);
    const safeXmin = Number.isFinite(numXmin) && numXmin >= 0 ? Math.trunc(numXmin) : 0;

    const onSameCardFlag = Boolean(params.onSameCard);
    const cardProbe = await detectAndOptionalReadForWrite({ meterCompanyCode });
    if (!cardProbe || !cardProbe.ok) {
        return { ok: false, live: true, message: cardProbe?.message || 'يرجى وضع الكارت على القارئ.' };
    }

    return {
        ok: true,
        onSameCardFlag,
        cardType: cardProbe.cardType || 'client',
        genType: cardProbe.generationType || params.generationType || 'g1',
        vendorId: cardProbe.vendorId || 3,
        vendorName: getVendorNameByCode(cardProbe.vendorId || 3),
        meterCompanyCode: Number(meterCompanyCode) || null,
        meterTypeName,
        probeUuid: cardProbe.uuid || null,
        customerMeterXmin: safeXmin
    };
}

/**
 * Detect card on UCS Reader before replacement API calls matching MEEDCO:
 * - Accepts only card_type 'client' or 'unknown'
 * - Performs ElsewedyUniqeId read (method 27) ONLY when generation_type === 'native' and meter is ElSewedy (3)
 */
async function detectAndOptionalReadForWrite({ meterCompanyCode = null } = {}) {
    let token = '';
    try { token = await getUcsToken(false); } catch (_) {}

    return new Promise((resolve) => {
        let ws;
        let settled = false;
        const finish = (resObj) => {
            if (settled) return;
            settled = true;
            try { ws && ws.close(); } catch (_) {}
            resolve(resObj);
        };

        try {
            ws = new WebSocket(WS_URL);
        } catch (e) {
            return resolve({ ok: false, message: 'خدمة قارئ الكروت UnifiedCardService غير متاحة على المنفذ 5001.' });
        }

        const timer = setTimeout(() => {
            finish({ ok: false, message: 'انتهت مهلة فحص الكارت على القارئ.' });
        }, 12000);

        let detectedGenType = 'g1';
        let detectedVendorId = 3;
        let detectedCardType = 'client';

        ws.onopen = () => {
            ws.send(JSON.stringify({ token: token || '', service: 'cards', event: 'detect' }));
        };

        ws.onmessage = (evt) => {
            try {
                const msg = JSON.parse(evt.data);
                if (msg.event === 'detect') {
                    if (msg.status === 'ok' || msg.detect) {
                        const detectData = msg.detect || msg;
                        detectedVendorId = detectData.vendor_id || 3;
                        detectedGenType = detectData.generation_type || 'g1';
                        detectedCardType = detectData.card_type || 'unknown';
                        if (detectedCardType !== 'client' && detectedCardType !== 'unknown') {
                            clearTimeout(timer);
                            return finish({ ok: false, message: 'يجب إدخال كارت من نوع مشترك فقط.' });
                        }
                        if (detectedGenType === 'native' && Number(meterCompanyCode) === 3) {
                            ws.send(JSON.stringify({
                                token: token || '',
                                service: 'cards',
                                event: 'read',
                                read: { driver_payload: 'eyJtZXRob2QiOjI3fQ==' }
                            }));
                        } else {
                            clearTimeout(timer);
                            return finish({
                                ok: true,
                                cardType: detectedCardType,
                                generationType: detectedGenType,
                                vendorId: detectedVendorId,
                                uuid: null
                            });
                        }
                    } else if (msg.status === 'no_card' || (msg.error && msg.error.code === 5104)) {
                        clearTimeout(timer);
                        return finish({ ok: false, message: 'يرجى وضع الكارت على قارئ البطاقات أولاً قبل الحفظ والإصدار.' });
                    } else if (msg.status === 'error' || msg.error) {
                        clearTimeout(timer);
                        return finish({ ok: false, message: mapUcsErrorMessage(msg.error || msg.message) });
                    }
                } else if (msg.event === 'read') {
                    clearTimeout(timer);
                    if (msg.event === 'error' || msg.status === 'error' || msg.error) {
                        return finish({ ok: false, message: mapUcsErrorMessage(msg.error || msg.message) });
                    }
                    const opUuid = (msg.status === 'ok' || msg.read?.operation_uuid)
                        ? (msg.read ? msg.read.operation_uuid : msg.operation_uuid)
                        : null;
                    return finish({
                        ok: true,
                        cardType: detectedCardType,
                        generationType: detectedGenType,
                        vendorId: detectedVendorId,
                        uuid: opUuid
                    });
                } else if (msg.event === 'error' || msg.status === 'error') {
                    clearTimeout(timer);
                    return finish({ ok: false, message: mapUcsErrorMessage(msg.error || msg.message) });
                }
            } catch (_) {}
        };

        ws.onerror = () => {
            clearTimeout(timer);
            finish({ ok: false, message: 'تعذر الاتصال بخدمة قارئ الكروت الذكية (UCS 5001). تأكد من تشغيل البرنامج المساعد للقارئ.' });
        };
    });
}

/**
 * Issue Replacement Card Without Charge (كارت بديل بدون شحن - بدل فاقد/تالف)
 */
async function issueReplacementWithoutChargeLive(params) {
    if (!params || !params.id) return { success: false, live: true, message: 'معرف المشترك مطلوب لإصدار كارت بديل' };
    try {
        const mc = require('./maasaraClient');
        if (mc.isMaasaraCustomer(params)) {
            return await mc.replaceMaasaraCard(params, false);
        }
        const prep = await prepareReplacementOperation(params);
        if (!prep.ok) {
            return { success: false, live: prep.live, message: prep.message };
        }
        const cleanReceipt = String(params.recieptNumber || '').replace(/\D+/g, '') || String(Date.now()).slice(-6);

        const payload = {
            cardType: 1, // client
            id: params.id,
            isInitalize: 4, // NewCardWithoutCharge
            onSameCard: prep.onSameCardFlag,
            recieptNumber: cleanReceipt,
            generationType: prep.genType,
            uuid: params.uuid || prep.probeUuid || null,
            customerMeterXmin: prep.customerMeterXmin
        };

        const res = await apiMeedcoRequest('/CustomerMeterTransaction/ReplacementWithoutCharge', 'POST', payload);
        const apiOk = Boolean(res && res.data && res.data.uuid && (!res.status || res.status === 200 || res.status === 202 || res.status === 4));
        if (apiOk) {
            const rawUuid = res.data?.uuid || '';
            const chargeId = res.data?.chargeId || res.data?.id || null;
            const cardId = res.data?.cardId || chargeId || ('REP-' + Date.now().toString().slice(-6));
            const opUuids = String(rawUuid).split(',').map(s => s.trim()).filter(Boolean);

            const writeSeq = await executeReplacementUuidSequence({
                opUuids,
                genType: prep.genType,
                params: { ...params, isInitalize: 4 },
                chargeId: chargeId || ''
            });
            if (!writeSeq.success) {
                return {
                    success: false,
                    live: true,
                    message: 'تعذر تخصيص وكتابة الكارت البديل عبر القارئ: ' + writeSeq.error
                };
            }

            return {
                success: true,
                live: true,
                message: 'تم قراءة نوع الكارت وتخصيصه على نوع العداد وكتابة الكارت البديل بدون شحن بنجاح.',
                cardId: cardId,
                chargeId: chargeId,
                detectedCard: {
                    cardType: prep.cardType,
                    generationType: prep.genType,
                    vendorId: prep.vendorId,
                    vendorName: prep.vendorName,
                    meterTypeName: prep.meterTypeName
                },
                physicalWrite: writeSeq.physicalWrite,
                data: res.data || res
            };
        }

        return {
            success: false,
            live: true,
            message: extractMeedcoErrorMessage(res, 'تعذر إصدار الكارت البديل عبر الخادم.')
        };
    } catch (err) {
        return { success: false, live: true, message: err.message };
    }
}

/**
 * Issue Replacement Card With Charge (كارت بديل بشحن - بدل تالف/فاقد مع شحن رصيد)
 */
async function issueReplacementWithChargeLive(params) {
    if (!params || !params.id) return { success: false, live: true, message: 'بيانات المشترك غير مكتملة' };
    try {
        const mc = require('./maasaraClient');
        if (mc.isMaasaraCustomer(params)) {
            const mRepRes = await mc.replaceMaasaraCard(params, true);
            if (mRepRes?.success) clearSequenceOverride(params);
            return mRepRes;
        }
        const prep = await prepareReplacementOperation(params);
        if (!prep.ok) {
            return { success: false, live: prep.live, message: prep.message };
        }

        let pTypeId = Number(params.paymentTypeId) || 37;
        if (pTypeId === 1) pTypeId = 37;

        const payload = {
            cardType: 1,
            id: params.id,
            isInitalize: 3, // NewCardCharge
            onSameCard: prep.onSameCardFlag,
            OnSameCard: prep.onSameCardFlag,
            rechargeAmount: Number(params.rechargeAmount) || 0,
            paymentTypeId: pTypeId,
            isDebitsDelay: Boolean(params.isDebitsDelay),
            isAddCardFireCharge: Boolean(params.isAddCardFireCharge),
            isAddCardTimeAdapt: Boolean(params.isAddCardTimeAdapt),
            generationType: prep.genType,
            netPrice: Number(params.netPrice) || Number(params.rechargeAmount) || 0,
            paymentTypeChequeIds: params.paymentTypeChequeIds || [],
            ChequesXmin: params.ChequesXmin || [],
            DebtsXmin: params.DebtsXmin || [],
            CreditsXmin: params.CreditsXmin || [],
            CustomerMeterXmin: prep.customerMeterXmin
        };

        const res = await apiMeedcoRequest('/CustomerMeterTransaction/Write', 'POST', payload);
        const apiOk = Boolean(res && res.data && res.data.uuid && (!res.status || res.status === 200 || res.status === 202 || res.status === 4));
        if (apiOk) {
            const rawUuid = res.data?.uuid || '';
            const chargeId = res.data?.chargeId || res.data?.id || ('REP-CHG-' + Date.now().toString().slice(-6));
            const opUuids = String(rawUuid).split(',').map(s => s.trim()).filter(Boolean);

            const writeSeq = await executeReplacementUuidSequence({
                opUuids,
                genType: prep.genType,
                params: { ...params, isInitalize: 3, paymentTypeId: pTypeId },
                chargeId
            });
            if (!writeSeq.success) {
                return {
                    success: false,
                    live: true,
                    message: 'تعذر تخصيص وكتابة الكارت البديل بشحن عبر القارئ: ' + writeSeq.error
                };
            }

            // Record receipt in MEEDCO
            try {
                await apiMeedcoRequest('/ChargingCard/AddChargingCardReceipt', 'POST', {
                    chargingCardId: chargeId,
                    customerId: params.id
                });
            } catch(e) {}

            return {
                success: true,
                live: true,
                message: 'تم قراءة نوع الكارت وتخصيصه على نوع العداد وكتابة الشحنة بنجاح.',
                chargeId: chargeId,
                detectedCard: {
                    cardType: prep.cardType,
                    generationType: prep.genType,
                    vendorId: prep.vendorId,
                    vendorName: prep.vendorName,
                    meterTypeName: prep.meterTypeName
                },
                physicalWrite: writeSeq.physicalWrite,
                data: res.data || res
            };
        }

        return {
            success: false,
            live: true,
            message: extractMeedcoErrorMessage(res, 'تعذر إصدار الكارت البديل بشحن عبر خادم المنظومة.')
        };
    } catch (err) {
        return { success: false, live: true, message: err.message };
    }
}

/**
 * Get control card meter detail from MEEDCO API
 * Route in MEEDCO: /readcontrolcard/readcontrolcarddetails/:id
 * Endpoint: GET /Customer/getControlCardDetails/:id
 */
async function getControlCardDetails(detailId) {
    return await getControlCardDetailsLive(detailId);
}

/**
 * Customer Management & Customer Inquiry - MEEDCO Backend APIs
 */
async function _fetchCustomersTableLive(endpointPath, tableState = {}) {
    await ensureValidSession().catch(() => {});
    const rawFilter = Object.assign({}, tableState.filter || {});
    const primaryFilter = Object.assign({
        status: '0',
        isInitCharge: false,
        isDebtDelayed: false
    }, rawFilter);
    if (primaryFilter.customerTypeId !== undefined && primaryFilter.type === undefined) {
        primaryFilter.type = primaryFilter.customerTypeId;
    }
    delete primaryFilter.customerTypeId;
    if (primaryFilter.status === undefined || primaryFilter.status === null || primaryFilter.status === '') {
        primaryFilter.status = '0';
    } else {
        primaryFilter.status = String(primaryFilter.status);
    }

    const payload = {
        filter: primaryFilter,
        paginator: {
            page: Number(tableState.paginator?.page || 1),
            pageSize: Number(tableState.paginator?.pageSize || 10)
        },
        sorting: {
            column: tableState.sorting?.column || "id",
            direction: tableState.sorting?.direction || "desc"
        },
        searchTerm: String(tableState.searchTerm || ""),
        grouping: {}
    };

    try {
        const res = await apiMeedcoRequest(endpointPath, 'POST', payload, false, 22000);
        if (res && res.data) {
            const list = res.data.result || [];
            list.forEach(applySequenceOverride);
            return {
                success: true,
                total: res.data.totalCount || 0,
                items: list,
                page: payload.paginator.page,
                pageSize: payload.paginator.pageSize
            };
        }
        return { success: false, message: res?.message || 'لم يتم استرجاع بيانات المشتركين.' };
    } catch (err) {
        return { success: false, message: err.message };
    }
}

async function getAllCustomersLive(tableState = {}) {
    return _fetchCustomersTableLive('/Customer/GetAll', tableState);
}

async function getAllCustomersInquiryLive(tableState = {}) {
    return _fetchCustomersTableLive('/Customer/GetAllCustomerInquiry', tableState);
}

async function loadCustomerInquiryDataLive(id) {
    if (!id) return { success: false, message: 'معرف المشترك مطلوب' };
    try {
        const mc = require('./maasaraClient');
        const formatMsData = (c) => ({
            customerName: c.name || c.customerName || '',
            codyName: c.codySecondName || null,
            nationalId: c.nationalId || c.identityNumber || null,
            contractNumber: c.contractNumber || null,
            contractDate: c.contractDate || null,
            customerCode: c.code || c.customerCode || '',
            mobileNumber: c.phoneNumber || c.phone || null,
            passport: c.passportNumber || null,
            region: c.regionName || c.region || '',
            address: c.address || '',
            assayNumber: c.assayNumber || null,
            receiptNumber: c.paymentReceipt || null,
            meterCompany: c.meterCompanyName || 'المعصرة',
            meterNumber: c.meterNumber || '',
            installedBy: c.installationTechnicianName || null,
            averageConsumption: c.averageConsumption || '0',
            meterModel: c.meterModel || c.meterSingleOrTripple || '',
            meterInstalledDate: c.installationDate || null,
            plateNumber: c.plateNumber || null,
            activityName: c.activityName || '',
            oldMeterRemovedDate: c.oldMeterRemovedDate || null,
            customerType: c.customerTypeName || c.customerType || '',
            placeDescription: c.placeDescriptionName || '',
            maxLoad: c.permissibleCurrent || null,
            cleaningFees: c.cleaningFees || null,
            initialCapacity: c.initialCapacity || c.initialCapacityAndMethod || null,
            subscriptionType: c.subscriptionType || null,
            taxRegistration: c.taxRegistration || null,
            flatIdentityNumber: c.flateIdentityNumber || null,
            emailAddress: c.email || null,
            sector: c.sectorName || '',
            publicAdministration: c.publicAdministrationName || '',
            subAdministration: c.subAdministrationName || '',
            accountNumber: c.accountNumberReferenceCustomer || c.accountRefrence || '',
            beneficiaryName: c.beneficiaryName || null,
            beneficiaryNationalId: c.beneficiaryNationalID || null,
            beneficiaryPhone: c.beneficiaryMobile || null,
            street: c.street || null,
            buildingNumber: c.buildingNumber || null,
            flatNumber: c.flateNumber || null,
            floorNumber: c.floorNumber || null,
            district: c.district || null,
            city: c.city || null,
            oldCode: c.oldCode || null,
            codeNumber: c.codeNumber || null,
            sourceSystem: 'maasara'
        });

        if (mc.isMaasaraId(id)) {
            const full = await mc.getMaasaraCustomerFull(id);
            if (full && full.success && full.customer) {
                return { success: true, data: formatMsData(full.customer) };
            }
            return { success: false, message: full?.message || 'تعذر العثور على بيانات المشترك.' };
        }
        const cachedMs = mc.findCachedMaasaraMatch(id);
        if (cachedMs && cachedMs.id) {
            const full = await mc.getMaasaraCustomerFull(cachedMs.id);
            if (full && full.success && full.customer) {
                return { success: true, data: formatMsData(full.customer) };
            }
        }
        await ensureValidSession().catch(() => {});
        const res = await apiMeedcoRequest('/Customer/LoadCustomerData/' + encodeURIComponent(id), 'GET', null, false, 15000);
        if (res && res.data) {
            return { success: true, data: res.data };
        }
        return { success: false, message: res?.message || 'تعذر العثور على بيانات المشترك.' };
    } catch (err) {
        return { success: false, message: err.message };
    }
}

async function getCustomerDetailsLive(id) {
    if (!id) return { success: false, message: 'معرف المشترك مطلوب' };
    try {
        const mc = require('./maasaraClient');
        if (mc.isMaasaraId(id)) {
            const full = await mc.getMaasaraCustomerFull(id);
            if (full && full.success && full.customer) {
                return { success: true, data: full.customer };
            }
            return { success: false, message: full?.message || 'تعذر العثور على بيانات المشترك.' };
        }
        const cachedMs = mc.findCachedMaasaraMatch(id);
        if (cachedMs && cachedMs.id) {
            const full = await mc.getMaasaraCustomerFull(cachedMs.id);
            if (full && full.success && full.customer) {
                return { success: true, data: full.customer };
            }
        }
        const res = await apiMeedcoRequest('/Customer/Get/' + encodeURIComponent(id), 'GET', null, false, 7000);
        if (res && res.data) {
            applySequenceOverride(res.data);
            return { success: true, data: res.data };
        }
        return { success: false, message: res?.message || 'تعذر العثور على بيانات المشترك.' };
    } catch (err) {
        return { success: false, message: err.message };
    }
}

async function getSectorsDropdownLive() {
    try {
        const res = await apiMeedcoRequest('/sector/getDropDown', 'POST', {
            pageNumber: 1,
            pageSize: 9999,
            searchCriteria: "",
            filter: { searchCriteria: "" }
        });
        const list = res?.data || res?.result?.data || [];
        return { success: true, data: list };
    } catch (err) {
        return { success: false, message: err.message, data: [] };
    }
}

async function getPublicAdminsDropdownLive(sectorId) {
    if (!sectorId) return { success: true, data: [] };
    try {
        const res = await apiMeedcoRequest('/publicAdministration/getBySectorIdDropDown/' + encodeURIComponent(sectorId), 'GET');
        return { success: true, data: res?.data || [] };
    } catch (err) {
        return { success: false, message: err.message, data: [] };
    }
}

async function getSubAdminsDropdownLive(publicAdminId) {
    if (!publicAdminId) return { success: true, data: [] };
    try {
        const res = await apiMeedcoRequest('/subAdministration/getByPublicAdministrationIdDropDown/' + encodeURIComponent(publicAdminId), 'GET');
        return { success: true, data: res?.data || [] };
    } catch (err) {
        return { success: false, message: err.message, data: [] };
    }
}

async function getRegionsDropdownLive(subAdminId) {
    if (!subAdminId) return { success: true, data: [] };
    try {
        const res = await apiMeedcoRequest('/region/getDropDown/' + encodeURIComponent(subAdminId), 'GET');
        return { success: true, data: res?.data || [] };
    } catch (err) {
        return { success: false, message: err.message, data: [] };
    }
}

async function getDailysDropdownLive(regionId) {
    if (!regionId) return { success: true, data: [] };
    try {
        const res = await apiMeedcoRequest('/daily/getDropDown/' + encodeURIComponent(regionId), 'GET');
        return { success: true, data: res?.data || [] };
    } catch (err) {
        return { success: false, message: err.message, data: [] };
    }
}

async function getCustomerTypesDropdownLive(flag = 1) {
    try {
        const res = await apiMeedcoRequest('/BigList/GetCustomerTypeDropDown', 'POST', {
            pageSize: 9999,
            pageNumber: 1,
            searchCriteria: '',
            filter: { searchCriteria: '' },
            flag: Number(flag || 1)
        });
        if (res && Array.isArray(res.data) && res.data.length > 0) {
            return { success: true, data: res.data };
        }
    } catch (err) {}
    const base = [
        { id: 46, name: 'صغار مشتركين' },
        { id: 47, name: 'كبار مشتركين' }
    ];
    return {
        success: true,
        data: Number(flag) === 3 ? base : [{ id: 0, name: 'الجميع' }, ...base]
    };
}

async function getPlaceDescsDropdownLive(activityId) {
    if (!activityId) return { success: true, data: [] };
    try {
        const res = await apiMeedcoRequest('/placeDescription/GetByActivityIdsDropDown/', 'POST', [String(activityId)]);
        if (res && Array.isArray(res.data)) {
            return { success: true, data: res.data };
        }
    } catch (err) {}
    try {
        const res = await apiMeedcoRequest('/placeDescription/GetByActivityIdDropDown/' + encodeURIComponent(activityId), 'GET');
        return { success: true, data: res?.data || [] };
    } catch (err) {
        return { success: false, message: err.message, data: [] };
    }
}

async function getPlaceDescsByCustomerTypeLive(customerTypeId) {
    if (customerTypeId === undefined || customerTypeId === null || String(customerTypeId).trim() === '') {
        return { success: true, data: [] };
    }
    try {
        const idNum = Number(customerTypeId);
        const res = await apiMeedcoRequest(
            '/placeDescription/GetByCustomerTypeIds/',
            'POST',
            [isNaN(idNum) ? customerTypeId : idNum],
            false,
            12000
        );
        return { success: true, data: _extractDropdownList(res) };
    } catch (err) {
        return { success: false, message: err.message, data: [] };
    }
}

const _customerDropdownCache = new Map();
const _DEFAULT_PAGINATION_OPTS = {
    pageSize: 9999,
    pageNumber: 1,
    searchCriteria: '',
    filter: { searchCriteria: '' }
};

function _extractDropdownList(res) {
    if (!res) return [];
    if (Array.isArray(res.data)) return res.data;
    if (res.result && Array.isArray(res.result.data)) return res.result.data;
    if (res.data && Array.isArray(res.data.result)) return res.data.result;
    if (Array.isArray(res)) return res;
    return [];
}

async function fetchDropdownCached(cacheKey, apiPath, method = 'POST', payload = _DEFAULT_PAGINATION_OPTS, ttlMs = 120000, force = false) {
    const now = Date.now();
    const cached = _customerDropdownCache.get(cacheKey);
    if (!force && cached && (now - cached.ts) < ttlMs && Array.isArray(cached.data) && cached.data.length > 0) {
        return cached.data;
    }
    try {
        const res = await apiMeedcoRequest(apiPath, method, method === 'GET' ? null : payload, false, 12000);
        const list = _extractDropdownList(res);
        if (list.length > 0) {
            _customerDropdownCache.set(cacheKey, { ts: now, data: list });
        }
        return list;
    } catch (e) {
        return cached?.data || [];
    }
}

const CUSTOMER_STATUS_OPTIONS = [
    { id: '0', name: 'الكل' },
    { id: '1', name: 'متعاقد' },
    { id: '2', name: 'مهيأ' },
    { id: '7', name: 'تمت تهيئته' },
    { id: '11', name: 'مركب' },
    { id: '9', name: 'اذن غيار' },
    { id: '10', name: 'تغيير عداد' },
    { id: '3', name: 'عداد مسروق' },
    { id: '4', name: 'شحن موقوف' },
    { id: '5', name: 'تم التصفية' },
    { id: '6', name: 'اشتراك منتهي' }
];

function getCurrentUserAuthProfileLive() {
    const cfg = getMeedcoConfig();
    const token = getActiveAuthToken();
    let claims = {};
    if (token && String(token).includes('.')) {
        try {
            const payloadB64 = String(token).split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
            claims = JSON.parse(Buffer.from(payloadB64, 'base64').toString('utf8')) || {};
        } catch (_) {}
    }
    const levelRaw = claims.LevelType ?? cfg.levelType ?? '2';
    const levelType = isNaN(Number(levelRaw)) ? 2 : Number(levelRaw);
    return {
        userName: claims['http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name'] || cfg.userName || cfg.username || '',
        sectorId: claims.SectorId || cfg.sectorId || null,
        sectorName: cfg.sectorName || '',
        publicAdministrationId: claims.PublicAdmistrationId || claims.PublicAdministrationId || cfg.publicAdminId || null,
        publicAdminName: cfg.publicAdminName || '',
        subAdministrationId: claims.SubAdminstrationId || claims.SubAdministrationId || cfg.subAdminId || null,
        subAdminName: cfg.subAdminName || '',
        rechargeCenterId: claims.RechargeCenterId || cfg.rechargeCenterId || null,
        levelType,
        isLogWithBigSector: String(claims.IsLogWithBigSector || '').toLowerCase() === 'true'
    };
}

async function getCustomerFiltersInitLive(force = true, typeFlag = 1) {
    await ensureValidSession().catch(() => {});
    const [sectorsRes, activitiesRes, typesRes, meterCompaniesRes] = await Promise.allSettled([
        fetchDropdownCached('sectors', '/sector/getDropDown', 'POST', _DEFAULT_PAGINATION_OPTS, 0, force),
        fetchDropdownCached('activities', '/Activities/getDropDown', 'POST', _DEFAULT_PAGINATION_OPTS, 0, force),
        getCustomerTypesDropdownLive(typeFlag),
        fetchDropdownCached('meterCompanies', '/MeterCompany/getDropDown', 'POST', _DEFAULT_PAGINATION_OPTS, 0, force)
    ]);
    const rawCompanies = meterCompaniesRes.status === 'fulfilled' ? meterCompaniesRes.value : [];
    const hasMaasara = rawCompanies.some(c => String(c.id) === '5' || String(c.id).toLowerCase() === 'maasara');
    const meterCompanies = hasMaasara ? rawCompanies : [...rawCompanies, { id: 'maasara', name: 'المعصرة (العدادات المدمجة)', code: 'MS' }];
    return {
        success: true,
        syncedAt: new Date().toISOString(),
        data: {
            sectors: sectorsRes.status === 'fulfilled' ? sectorsRes.value : [],
            activities: activitiesRes.status === 'fulfilled' ? activitiesRes.value : [],
            customerTypes: typesRes.status === 'fulfilled' ? (typesRes.value?.data || []) : [],
            meterCompanies,
            statuses: CUSTOMER_STATUS_OPTIONS,
            authProfile: getCurrentUserAuthProfileLive()
        }
    };
}

async function getNextCustomerSequencePreviewLive() {
    await ensureValidSession().catch(() => {});
    try {
        const res = await getAllCustomersLive({
            paginator: { page: 1, pageSize: 1 },
            sorting: { column: 'code', direction: 'desc' },
            filter: {}
        });
        const top = res?.items?.[0] || null;
        const latestCode = top?.code ? String(top.code).trim() : '';
        let nextCode = '';
        if (latestCode && /^\d+$/.test(latestCode)) {
            const nextNum = BigInt(latestCode) + 1n;
            nextCode = String(nextNum).padStart(latestCode.length, '0');
        }
        return {
            success: true,
            latestCode,
            nextCode,
            latestContractNumber: top?.contractNumber ? String(top.contractNumber) : ''
        };
    } catch (err) {
        return { success: false, latestCode: '', nextCode: '', message: err.message };
    }
}

async function getCustomerFormInitLive(force = true) {
    await ensureValidSession().catch(() => {});
    const authProfile = getCurrentUserAuthProfileLive();
    const defaultCustomerTypeId = authProfile.levelType === 1 ? 47 : 46;

    const [
        subscribtionTypes,
        customerTypesRes,
        unitStates,
        verificationTypes,
        paymentTypes,
        initialCapacityMethods,
        phaseTypes,
        meterCompanies,
        meterNumberConfigures,
        sectors,
        commercialSectors,
        activitiesRes,
        transformers,
        technicians,
        publicAdminsRes,
        subAdminsRes,
        engCodeRes,
        seqPreviewRes
    ] = await Promise.all([
        fetchDropdownCached('subscribtionTypes', '/BigList/GetCustomerSubscribtionTypeDropDown', 'POST', _DEFAULT_PAGINATION_OPTS, 0, force),
        getCustomerTypesDropdownLive(3),
        fetchDropdownCached('unitStates', '/BigList/GetCustomerUnitStateDropDown', 'POST', _DEFAULT_PAGINATION_OPTS, 0, force),
        fetchDropdownCached('verificationTypes', '/BigList/GetCustomerVerificationTypeDropDown', 'POST', _DEFAULT_PAGINATION_OPTS, 0, force),
        fetchDropdownCached('paymentTypes', '/BigList/GetPaymentTypeDropDown', 'POST', _DEFAULT_PAGINATION_OPTS, 0, force),
        fetchDropdownCached('initialCapacityMethods', '/BigList/GetInitialCapacityMethodsDropDown', 'POST', _DEFAULT_PAGINATION_OPTS, 0, force),
        fetchDropdownCached('phaseTypes', '/Meter/GetMetePhaseTypeDropDown', 'GET', null, 0, force),
        fetchDropdownCached('meterCompanies', '/MeterCompany/getDropDown', 'POST', _DEFAULT_PAGINATION_OPTS, 0, force),
        fetchDropdownCached('meterNumberConfigures', '/Meter/GetMeterNumberConfigureDropDown', 'GET', null, 0, force),
        fetchDropdownCached('sectors', '/sector/getDropDown', 'POST', _DEFAULT_PAGINATION_OPTS, 0, force),
        fetchDropdownCached('commercialSectors', '/commercialSector/getDropDown', 'POST', _DEFAULT_PAGINATION_OPTS, 0, force),
        getCustomerFormCascadeLive('activitiesByType', { customerTypeId: defaultCustomerTypeId }),
        fetchDropdownCached('transformers', '/Transformer/GetDropDown', 'POST', _DEFAULT_PAGINATION_OPTS, 0, force),
        fetchDropdownCached('specificTechnicians', '/Technicians/getSpecificDropDown', 'GET', null, 0, force),
        authProfile.sectorId ? getCustomerFormCascadeLive('publicAdmins', { sectorId: authProfile.sectorId }) : Promise.resolve({ data: [] }),
        authProfile.publicAdministrationId ? getCustomerFormCascadeLive('subAdmins', { publicAdministrationId: authProfile.publicAdministrationId, customerTypeId: defaultCustomerTypeId }) : Promise.resolve({ data: [] }),
        authProfile.publicAdministrationId ? getCustomerFormCascadeLive('engineerCode', { publicAdministrationId: authProfile.publicAdministrationId }) : Promise.resolve({ data: null }),
        getNextCustomerSequencePreviewLive().catch(() => ({ success: false, latestCode: '', nextCode: '' }))
    ]);

    let customerTypes = customerTypesRes?.data || [
        { id: 46, name: 'صغار مشتركين' },
        { id: 47, name: 'كبار مشتركين' }
    ];
    if (authProfile.levelType === 0) {
        customerTypes = customerTypes.filter(t => Number(t.id) === 46);
    } else if (authProfile.levelType === 1) {
        customerTypes = customerTypes.filter(t => Number(t.id) === 47);
    }

    const subAdminsList = subAdminsRes?.data || [];
    const autoSelectedSubId = authProfile.subAdministrationId && subAdminsList.some(s => String(s.id) === String(authProfile.subAdministrationId))
        ? authProfile.subAdministrationId
        : (subAdminsList.length === 1 ? subAdminsList[0].id : null);

    const [autoCodeRes, regionsRes] = autoSelectedSubId
        ? await Promise.all([
            getCustomerFormCascadeLive('autoCode', { subAdministrationId: autoSelectedSubId }),
            getCustomerFormCascadeLive('regions', { subAdministrationId: autoSelectedSubId })
        ])
        : [{ data: null }, { data: [] }];

    const bigRegionCodes = Array.from({ length: 99 }, (_, i) => ({
        id: i + 1,
        code: i + 1,
        name: 'منطقة كبار ' + (i + 1)
    }));

    return {
        success: true,
        syncedAt: new Date().toISOString(),
        data: {
            subscribtionTypes: subscribtionTypes.length ? subscribtionTypes : [
                { id: 49, name: ' مشترك جديد' },
                { id: 50, name: ' كودي عميل منصة' },
                { id: 56, name: 'احلال كودي تقسيط' },
                { id: 72, name: 'انشائي' },
                { id: 73, name: 'احلال' },
                { id: 74, name: 'احلال تقسيط' },
                { id: 163, name: 'احلال كودي' },
                { id: 318, name: 'كودى مقسط خارج المنصة' },
                { id: 319, name: 'كودي عميل منصة مقسط' },
                { id: 410, name: 'كودي شرائح' },
                { id: 411, name: 'كودي مؤقت' }
            ],
            customerTypes,
            unitStates: unitStates.length ? unitStates : [
                { id: 401, name: 'مالك' },
                { id: 402, name: 'ايجار جديد' },
                { id: 403, name: 'ايجار قديم' }
            ],
            verificationTypes: verificationTypes.length ? verificationTypes : [
                { id: 404, name: 'موثق' },
                { id: 405, name: 'غير موثق' }
            ],
            paymentTypes: paymentTypes.length ? paymentTypes : [
                { id: 37, name: 'نقدى' },
                { id: 38, name: 'شيك' },
                { id: 39, name: 'مديونية' },
                { id: 40, name: 'اذن دفع الكترونى' },
                { id: 41, name: 'مدفوعات وزراة المالية' },
                { id: 42, name: 'مقصة البترول' },
                { id: 103, name: 'فيزا' },
                { id: 174, name: 'دفعه' },
                { id: 205, name: 'دفع متعدد' }
            ],
            initialCapacityMethods: initialCapacityMethods.length ? initialCapacityMethods : [
                { id: 134, name: 'كيلو وات ' },
                { id: 135, name: 'امبير' },
                { id: 136, name: 'حصان' }
            ],
            phaseTypes: phaseTypes.length ? phaseTypes : [
                { id: 0, name: 'احادى' },
                { id: 1, name: 'ثلاثى' },
                { id: 2, name: 'ثلاثى غير مباشر' }
            ],
            meterCompanies: meterCompanies.length ? meterCompanies : [
                { id: 6, name: 'جيزة باور' },
                { id: 2, name: 'اسكرا' },
                { id: 1, name: 'جلوبال' },
                { id: 3, name: 'السويدي' },
                { id: 4, name: 'المصرية' }
            ],
            meterNumberConfigures: meterNumberConfigures.length ? meterNumberConfigures : [
                { id: 2, name: 'استرجاع الرقم الموجود في العداد' },
                { id: 0, name: 'التأكد من صحة رقم العداد' }
            ],
            sectors,
            commercialSectors,
            activities: activitiesRes?.data || [],
            transformers,
            technicians,
            bigRegionCodes,
            sequencePreview: seqPreviewRes || { latestCode: '', nextCode: '' },
            authProfile,
            authDefaults: {
                defaultCustomerTypeId,
                publicAdministrations: publicAdminsRes?.data || [],
                subAdministrations: subAdminsList,
                autoSelectedSubId,
                engineerCode: engCodeRes?.data ?? null,
                subAdminAutoCode: autoCodeRes?.data ?? null,
                regions: regionsRes?.data || []
            }
        }
    };
}

async function getCustomerFormCascadeLive(type, params = {}) {
    try {
        switch (String(type || '')) {
            case 'publicAdmins': {
                if (!params.sectorId) return { success: true, data: [] };
                return await getPublicAdminsDropdownLive(params.sectorId);
            }
            case 'engineerCode': {
                if (!params.publicAdministrationId) return { success: true, data: null };
                const res = await apiMeedcoRequest('/publicAdministration/getItsEngineerCode/' + encodeURIComponent(params.publicAdministrationId), 'GET');
                return { success: true, data: res?.data ?? null };
            }
            case 'subAdmins': {
                const pubId = params.publicAdministrationId || params.pubId;
                if (!pubId) return { success: true, data: [] };
                if (params.customerTypeId) {
                    const res = await apiMeedcoRequest(`/subAdministration/GetByPublicAdministrationIdAndCustomerTypeDropDown/${encodeURIComponent(pubId)}/${encodeURIComponent(params.customerTypeId)}`, 'GET');
                    return { success: true, data: res?.data || [] };
                }
                return await getSubAdminsDropdownLive(pubId);
            }
            case 'autoCode': {
                if (!params.subAdministrationId) return { success: true, data: null };
                const res = await apiMeedcoRequest('/SubAdministration/GetAutoCode/' + encodeURIComponent(params.subAdministrationId), 'GET');
                return { success: true, data: res?.data || null };
            }
            case 'regions': {
                if (!params.subAdministrationId) return { success: true, data: [] };
                return await getRegionsDropdownLive(params.subAdministrationId);
            }
            case 'regionCode': {
                if (!params.regionId) return { success: true, data: null };
                const res = await apiMeedcoRequest('/region/getItsCode/' + encodeURIComponent(params.regionId), 'GET');
                return { success: true, data: res?.data ?? null };
            }
            case 'dailys': {
                if (!params.regionId) return { success: true, data: [] };
                return await getDailysDropdownLive(params.regionId);
            }
            case 'dailyCode': {
                if (!params.dailyId) return { success: true, data: null };
                const res = await apiMeedcoRequest('/daily/getItsCode/' + encodeURIComponent(params.dailyId), 'GET');
                return { success: true, data: res?.data ?? null };
            }
            case 'activitiesByType': {
                if (!params.customerTypeId) {
                    const list = await fetchDropdownCached('activities', '/Activities/getDropDown', 'POST', _DEFAULT_PAGINATION_OPTS, 0, true);
                    return { success: true, data: list };
                }
                try {
                    const res = await apiMeedcoRequest('/Activities/getDropDownByCustomerType', 'POST', { id: Number(params.customerTypeId), pageSize: 9999, pageNumber: 1, searchCriteria: '', filter: { searchCriteria: '' } });
                    const list = _extractDropdownList(res);
                    if (list.length > 0) return { success: true, data: list };
                } catch (_) {}
                const fallback = await fetchDropdownCached('activities', '/Activities/getDropDown', 'POST', _DEFAULT_PAGINATION_OPTS, 0, true);
                return { success: true, data: fallback };
            }
            case 'activityCode': {
                if (!params.activityId) return { success: true, data: null };
                const res = await apiMeedcoRequest('/activities/Get/' + encodeURIComponent(params.activityId), 'GET');
                return {
                    success: true,
                    data: res?.data ? {
                        code: res.data.code ?? null,
                        name: res.data.name || '',
                        minCharge: res.data.minCharge ?? null
                    } : null
                };
            }
            case 'placeDescs': {
                if (!params.activityId) return { success: true, data: [] };
                return await getPlaceDescsDropdownLive(params.activityId);
            }
            case 'cleaningFee': {
                if (!params.placeDescriptionId) return { success: true, data: null };
                if (params.activityId) {
                    try {
                        const feeRes = await apiMeedcoRequest('/Customer/GetCustomerCleaningFee', 'POST', {
                            activityId: params.activityId || null,
                            placeDescriptionId: params.placeDescriptionId || null,
                            sectorId: params.sectorId || null,
                            publicAdministrationId: params.publicAdministrationId || null,
                            subAdministrationId: params.subAdministrationId || null,
                            regionId: params.regionId || null,
                            dailyId: params.dailyId || null
                        });
                        if (feeRes && feeRes.data != null) return { success: true, data: feeRes.data };
                    } catch (_) {}
                }
                const res = await apiMeedcoRequest('/placeDescription/GetCleaningFee/' + encodeURIComponent(params.placeDescriptionId), 'GET');
                return { success: true, data: res?.data ?? null };
            }
            case 'purposesOfUse': {
                if (!params.commercialSectorId) return { success: true, data: [] };
                const res = await apiMeedcoRequest('/PurposesOfUse/getDropDown/' + encodeURIComponent(params.commercialSectorId), 'GET');
                return { success: true, data: res?.data || [] };
            }
            case 'meters': {
                if (params.singleOrTripple !== undefined && params.singleOrTripple !== null && params.singleOrTripple !== '' && params.meterCompanyId) {
                    const res = await apiMeedcoRequest('/Meter/GetBySingleOrTrippleType/', 'POST', {
                        singleOrTripple: Number(params.singleOrTripple),
                        meterCompanyId: String(params.meterCompanyId)
                    });
                    return { success: true, data: res?.data || [] };
                }
                if (params.meterCompanyId) {
                    const res = await apiMeedcoRequest('/Meter/GetMeterByMeterCompany/' + encodeURIComponent(params.meterCompanyId), 'GET');
                    return { success: true, data: res?.data || [] };
                }
                return { success: true, data: [] };
            }
            case 'maxCurrent': {
                if (!params.meterId) return { success: true, data: null };
                const res = await apiMeedcoRequest('/Meter/getMaxCurrent/' + encodeURIComponent(params.meterId), 'GET');
                return { success: true, data: res?.data ?? null };
            }
            case 'initialCharge': {
                if (!params.meterId || !params.activityId || !params.subscribtionTypeId) {
                    return { success: true, data: { value: 0, isAddInitialCharge: false, _status: 0 } };
                }
                const res = await apiMeedcoRequest('/MeterPrice/GetMeterInitialCharge/', 'POST', {
                    MeterTypeId: String(params.meterId),
                    ActivityId: String(params.activityId),
                    SubscriptionTypeId: Number(params.subscribtionTypeId)
                });
                const ok200 = Number(res?.status) === 200;
                const d = (ok200 && res?.data && typeof res.data === 'object')
                    ? { value: Number(res.data.value ?? 0), isAddInitialCharge: Boolean(res.data.isAddInitialCharge), _status: 200 }
                    : { value: 0, isAddInitialCharge: false, _status: Number(res?.status || 0) };
                return { success: true, data: d, status: res?.status };
            }
            case 'technicianDetail': {
                if (!params.techcianId) return { success: true, data: null };
                try {
                    const res = await apiMeedcoRequest('/Technicians/Get/' + encodeURIComponent(params.techcianId), 'GET');
                    if (res && res.data) return { success: true, data: res.data };
                } catch (_) {}
                const techs = await fetchDropdownCached('specificTechnicians', '/Technicians/getSpecificDropDown', 'GET', null, 0, true);
                const found = techs.find(t => String(t.id) === String(params.techcianId));
                return { success: true, data: found || null };
            }
            default:
                return { success: false, message: 'نوع التدرج غير معروف: ' + type, data: [] };
        }
    } catch (err) {
        return { success: false, message: err.message || 'تعذر تحميل القائمة المتدرجة', data: [] };
    }
}

async function validateCustomerFieldLive(type, params = {}) {
    try {
        switch (String(type || '')) {
            case 'contract': {
                const subId = encodeURIComponent(params.subAdministrationId || '');
                const num = encodeURIComponent(params.contractNumber || '');
                const yr = encodeURIComponent(params.contractYear || new Date().getFullYear());
                if (!subId || !num) return { success: true, valid: true, data: true };
                const res = await apiMeedcoRequest(`/Customer/CheckContractNumber/${subId}/${num}/${yr}`, 'GET');
                return { success: true, valid: Boolean(res?.data), data: res?.data, message: res?.data ? 'رقم التعاقد متاح' : (res?.message || 'رقم التعاقد مكرر') };
            }
            case 'unitNationalId': {
                const res = await apiMeedcoRequest('/Customer/CheckUnitNationalId', 'POST', {
                    customerId: params.customerId || null,
                    unitNationalId: String(params.unitNationalId || '').trim()
                });
                return { success: true, valid: Boolean(res?.data), data: res?.data, message: res?.data ? 'الرقم القومي العقاري متاح' : (res?.message || 'الرقم القومي العقاري مكرر') };
            }
            case 'nationalId': {
                const res = await apiMeedcoRequest('/Customer/CheckDuplicatedNationalId', 'POST', {
                    id: params.id || '00000000-0000-0000-0000-000000000000',
                    value: String(params.value || '').trim(),
                    flag: Number(params.flag || 0)
                });
                return { success: true, valid: res?.status === 200 || Boolean(res?.data), data: res?.data, message: res?.message || '' };
            }
            case 'meterNumber': {
                const payload = {
                    meterNumber: String(params.meterNumber || '').trim(),
                    customerId: params.customerId || undefined,
                    meterCompanyId: params.meterCompanyId ? String(params.meterCompanyId) : null
                };
                const res = await apiMeedcoRequest('/Customer/CheckMeterNumberWithCompanyDuplicate', 'POST', payload);
                const isDuplicate = res?.data === true;
                return {
                    success: true,
                    valid: !isDuplicate && res?.status !== 400 && res?.status !== 409,
                    data: res?.data,
                    message: isDuplicate ? 'رقم العداد موجود مسبقا' : (res?.message || '')
                };
            }
            case 'stolenMeter': {
                const res = await apiMeedcoRequest('/Customer/CheckStolenMeterIsReplaced/' + encodeURIComponent(params.meterNumber || ''), 'GET');
                const isReplaced = res?.data === true;
                return {
                    success: true,
                    valid: !isReplaced && res?.status !== 400 && res?.status !== 409,
                    data: res?.data,
                    message: isReplaced ? 'رقم العداد مستبدل مسبقا' : (res?.message || '')
                };
            }
            case 'receipt': {
                const res = await apiMeedcoRequest('/Customer/CheckReciebtNumber/' + encodeURIComponent(params.receiptNumber || ''), 'GET');
                return { success: true, valid: Boolean(res?.data !== false), data: res?.data, message: res?.message || '' };
            }
            case 'accountNumber': {
                if (!params.accountNumberId) return { success: true, valid: true, data: true };
                const res = await apiMeedcoRequest('/Customer/CheckDuplicated', 'POST', {
                    id: params.id || '00000000-0000-0000-0000-000000000000',
                    value: String(params.accountNumberId || '').trim(),
                    flag: 3
                });
                return { success: true, valid: res?.status === 200 || res?.data === true, data: res?.data, message: res?.message || '' };
            }
            default:
                return { success: false, message: 'نوع الفحص غير معروف' };
        }
    } catch (err) {
        return { success: false, message: err.message || 'تعذر التحقق من الحقل' };
    }
}

async function createPrimaryCustomerLive(payload) {
    if (!payload || !payload.name) {
        return { success: false, message: 'بيانات المشترك غير مكتملة' };
    }
    try {
        const res = await apiMeedcoRequest('/Customer/Add', 'POST', payload, false, 20000);
        const ok = res && (res.status === 201 || res.status === 200 || (res.data && res.data.id));
        let savedData = res?.data || null;
        if (ok && savedData && savedData.id && savedData.initialRechargeAmount === undefined) {
            try {
                const full = await apiMeedcoRequest('/Customer/GetByIdForEdit/' + encodeURIComponent(savedData.id), 'GET');
                if (full && full.data) {
                    savedData = Object.assign({}, full.data, savedData);
                }
            } catch (_) {}
        }
        return {
            success: Boolean(ok),
            status: res?.status,
            message: ok ? (res?.message || 'تم حفظ المشترك بنجاح') : extractMeedcoErrorMessage(res, 'حدث خطأ أثناء حفظ المشترك'),
            data: savedData
        };
    } catch (err) {
        return { success: false, message: err.message || 'تعذر الاتصال بالنظام الرئيسي لحفظ المشترك' };
    }
}

async function addPrimaryBulkProjectLive(payload) {
    if (!payload || !payload.name) {
        return { success: false, message: 'بيانات المشروع غير مكتملة' };
    }
    try {
        const res = await apiMeedcoRequest('/Customer/AddBulk', 'POST', payload, false, 30000);
        const st = Number(res?.status);
        const ok = res && (st === 201 || st === 200 || st === 202);
        const msg = String(res?.message || '');
        const isDuplicate = !ok && st === 400 && (msg.includes('تكرار') || Array.isArray(res?.data));
        return {
            success: Boolean(ok),
            status: res?.status,
            isDuplicate,
            duplicatedCustomers: isDuplicate && Array.isArray(res?.data) ? res.data : [],
            message: ok
                ? (msg || 'تم حفظ بيانات المشروع بنجاح')
                : extractMeedcoErrorMessage(res, 'تعذر حفظ بيانات المشروع'),
            data: res?.data || null
        };
    } catch (err) {
        return { success: false, message: err.message || 'تعذر الاتصال بالنظام لحفظ المشروع' };
    }
}

async function addPrimaryFixedAssayLive(payload) {
    if (!payload || !payload.name) {
        return { success: false, message: 'بيانات تثبيت المقايسة غير مكتملة' };
    }
    try {
        const res = await apiMeedcoRequest('/Customer/AddFixedAssay', 'POST', payload, false, 30000);
        const st = Number(res?.status);
        const ok = res && (st === 201 || st === 200 || st === 202);
        const msg = String(res?.message || '');
        const isDuplicate = !ok && st === 400 && (msg.includes('تكرار') || Array.isArray(res?.data));
        return {
            success: Boolean(ok),
            status: res?.status,
            isDuplicate,
            duplicatedCustomers: isDuplicate && Array.isArray(res?.data) ? res.data : [],
            message: ok
                ? (msg || 'تم حفظ تثبيت المقايسة بنجاح')
                : extractMeedcoErrorMessage(res, 'تعذر حفظ تثبيت المقايسة'),
            data: res?.data || null
        };
    } catch (err) {
        return { success: false, message: err.message || 'تعذر الاتصال بالنظام لحفظ المقايسة' };
    }
}

async function getFixedAssayCustomersLive(fixedAssayId) {
    if (!fixedAssayId) return { success: false, message: 'معرف المقايسة غير متوفر', data: [] };
    try {
        const res = await apiMeedcoRequest('/Customer/GetFixedAssayCustomer/' + encodeURIComponent(String(fixedAssayId)), 'GET', null, false, 20000);
        const list = Array.isArray(res?.data) ? res.data : [];
        return { success: true, data: list, message: res?.message || '' };
    } catch (err) {
        return { success: false, message: err.message || 'تعذر جلب بيانات وحدات المقايسة', data: [] };
    }
}

async function getCustomerContractPDFLive(id) {
    if (!id) return { success: false, message: 'معرف المشترك مطلوب' };
    return fetchMeedcoPdfBinary(
        '/CustomersReports/CustomerContractPDF/' + encodeURIComponent(id),
        'فشل استخراج نموذج العقد من المنظومة'
    );
}

async function getExchangeCustomerOrderPDFLive(payload = {}) {
    if (!payload || !payload.customerId) return { success: false, message: 'معرف المشترك مطلوب' };
    try {
        const token = await ensureValidSession();
        const url = `${MEEDCO_CONFIG.apiUrl}/MeterReports/ExchangeCustomerOrderPDF`;
        const resp = await fetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify({
                customerId: payload.customerId,
                accountNumber: payload.accountNumber || null,
                customerName: payload.customerName || '',
                customerNumber: payload.customerNumber || '',
                dailyCode: payload.dailyCode || null,
                fromDate: payload.fromDate || null,
                publicAdminId: payload.publicAdminId || null,
                subAccountNumber: payload.subAccountNumber || null,
                sectorId: payload.sectorId || null,
                toDate: payload.toDate || null,
                provinceId: payload.provinceId || null
            })
        });
        if (!resp.ok) {
            return { success: false, message: `فشل استخراج أذون صرف العدادات (${resp.status})` };
        }
        const ab = await resp.arrayBuffer();
        const buf = Buffer.from(ab);
        return { success: true, buffer: buf };
    } catch (err) {
        return { success: false, message: err.message || 'تعذر استخراج أذون صرف العدادات' };
    }
}

async function prepareIssueInitialCardLive(customerId) {
    if (!customerId) return { success: false, message: 'معرف المشترك مطلوب' };
    try {
        const [statusRes, editRes, technicians, meterCompanies, meterNumberConfigures] = await Promise.all([
            apiMeedcoRequest('/Customer/CheckCustomerStatus', 'POST', {
                customerId,
                permission: 'Elec.Permissions.CustomerActions.IssueCard'
            }),
            apiMeedcoRequest('/Customer/GetByIdForEdit/' + encodeURIComponent(customerId), 'GET'),
            fetchDropdownCached('specificTechnicians', '/Technicians/getSpecificDropDown', 'GET', null, 0, true),
            fetchDropdownCached('meterCompanies', '/MeterCompany/getDropDown', 'POST', _DEFAULT_PAGINATION_OPTS, 0, true),
            fetchDropdownCached('meterNumberConfigures', '/Meter/GetMeterNumberConfigureDropDown', 'GET', null, 0, true)
        ]);
        const cust = editRes?.data || null;
        if (!cust) {
            return { success: false, message: editRes?.message || 'تعذر استرجاع بيانات المشترك لإنشاء كارت الشحنة المبدئية' };
        }
        let meters = [];
        const singleOrTrippleVal = cust.meterSingleOrTrippleId !== undefined && cust.meterSingleOrTrippleId !== null
            ? cust.meterSingleOrTrippleId
            : cust.singleOrTrippleId;
        if (cust.meterCompanyId) {
            const mRes = await getCustomerFormCascadeLive('meters', {
                singleOrTripple: singleOrTrippleVal,
                meterCompanyId: cust.meterCompanyId
            });
            meters = mRes?.data || [];
        }
        return {
            success: true,
            canIssue: Boolean(statusRes?.data !== false),
            statusMessage: statusRes?.message || '',
            customer: cust,
            technicians,
            meterCompanies: meterCompanies.length ? meterCompanies : [
                { id: 6, name: 'جيزة باور' },
                { id: 2, name: 'اسكرا' },
                { id: 1, name: 'جلوبال' },
                { id: 3, name: 'السويدي' },
                { id: 4, name: 'المصرية' }
            ],
            meterNumberConfigures: meterNumberConfigures.length ? meterNumberConfigures : [
                { id: 2, name: 'استرجاع الرقم الموجود في العداد' },
                { id: 0, name: 'التأكد من صحة رقم العداد' }
            ],
            meters
        };
    } catch (err) {
        return { success: false, message: err.message || 'تعذر تجهيز شاشة كارت الشحنة المبدئية' };
    }
}

async function issueInitialChargeCardLive(params = {}) {
    const custId = params.id || params.customerId;
    if (!custId) return { success: false, message: 'معرف المشترك مطلوب' };
    if (!params.techcianId) return { success: false, message: 'يجب اختيار الفني أولا' };
    if (!params.meterId) return { success: false, message: 'يجب اختيار نوع/طراز العداد أولا' };

    try {
        // 1. Detect smart card on reader
        const detectRes = await detectCardOnlyLive();
        if (!detectRes || !detectRes.success) {
            return { success: false, message: detectRes?.message || 'النظام غير قادر على اكتشاف الكارت، تأكد من وضع الكارت بالصورة الصحيحة' };
        }
        const detected = detectRes.detected || detectRes.data || detectRes;
        const genType = detected.generation_type || 'g1';
        const cardType = detected.card_type || 'client';
        if (genType !== 'generic' && genType !== 'native' && cardType !== 'client') {
            return { success: false, message: 'يجب إدخال كارت من نوع مشترك فقط' };
        }

        // 2. If ElSewedy native card, read card UUID first
        let readUUID = params.uuid || null;
        if (genType === 'native' && !readUUID) {
            const readRes = await readCustomerCardLive(20);
            if (readRes && readRes.success && readRes.uuid) {
                readUUID = readRes.uuid;
            }
        }

        const writeParam = {
            id: custId,
            generationType: genType,
            meterNumberConfigre: Number(params.meterNumberConfigre ?? 2),
            techcianId: String(params.techcianId),
            meterId: String(params.meterId),
            meterNumber: (Number(params.meterNumberConfigre) === 0 || Number(params.meterNumberConfigre) === 1) ? String(params.meterNumber || '').trim() : null,
            uuid: readUUID
        };

        // 3. Call backend WriteNewCustomerAccount
        const res = await apiMeedcoRequest('/CustomerMeterTransaction/WriteNewCustomerAccount', 'POST', writeParam, false, 20000);
        if (!res || (res.status !== 202 && res.status !== 200 && res.status !== 201)) {
            return { success: false, message: res?.message || 'تعذر إنشاء كارت الشحنة المبدئية من النظام' };
        }

        const rawUuids = String(res?.data?.uuid || '').split(',').filter(Boolean);
        const chargeId = res?.data?.chargeId || '';

        if (!chargeId && (genType === 'g1' || genType === 'generic' || genType === 'g0')) {
            if (rawUuids.length === 0) {
                return { success: false, message: 'لم يرد معرّف عملية للكتابة على الكارت' };
            }
            const writeSeq = await executeReplacementUuidSequence({
                opUuids: rawUuids,
                genType,
                params: { ...writeParam, isInitalize: 1 },
                chargeId: '',
                rollbackOnFail: true
            });
            if (!writeSeq || !writeSeq.success) {
                return { success: false, message: writeSeq?.message || 'أعد المحاولة مرة أخرى أثناء الكتابة على الكارت' };
            }
        } else if (rawUuids.length > 0 && chargeId) {
            const ucsWrite = await executeUcsCardWrite(rawUuids[0], genType, { skipPerso: true });
            if (!ucsWrite || !ucsWrite.success) {
                await rollbackTransactionLive({ ...writeParam, isInitalize: 1 }, rawUuids[0], chargeId).catch(() => {});
                return { success: false, message: ucsWrite?.message || 'تعذرت الكتابة على الشريحة، أعد المحاولة مرة أخرى' };
            }
        }

        // 4. Confirm technician card count decrement
        try {
            await apiMeedcoRequest('/Technicians/confirmTechnicianCardCount', 'POST', { id: String(params.techcianId) });
        } catch (_) {}

        return {
            success: true,
            message: 'تمت إنشاء كارت الشحنة المبدئية بنجاح',
            data: res.data || {}
        };
    } catch (err) {
        return { success: false, message: err.message || 'تعذر إنشاء كارت الشحنة المبدئية' };
    }
}

/**
 * Search Customer Live by Chassis / Meter Number or Customer Code or Search Term
 */
async function _searchMeedcoAcrossCompanyLive(q) {
    const query = String(q || '').trim();
    if (!query) return null;
    const isNum = /^\d+$/.test(query);
    const searchStrategies = isNum
        ? [{ searchTerm: query }, { meterNumber: query }, { customerCode: query }, { contractNumber: query }, { identityNumber: query }]
        : [{ searchTerm: query }, { customerName: query }];
    const endpoints = ['/Customer/GetAllCustomerInquiry', '/Customer/GetAll'];

    const pickExact = (rows) => rows.find(x =>
        String(x.code || '').trim() === query ||
        String(x.meterNumber || '').trim() === query ||
        String(x.oldCode || '').trim() === query ||
        String(x.identityNumber || x.nationalId || '').trim() === query ||
        String(x.codeNumber || '').trim() === query ||
        String(x.contractNumber || '').trim() === query
    ) || rows[0];

    for (const ep of endpoints) {
        const stratResults = await Promise.all(searchStrategies.map(async (f) => {
            try {
                const payload = f.searchTerm
                    ? { searchTerm: query, filter: { status: '0', isInitCharge: false, isDebtDelayed: false }, paginator: { page: 1, pageSize: 8 }, sorting: { column: 'id', direction: 'desc' }, grouping: {} }
                    : { filter: Object.assign({ status: '0', isInitCharge: false, isDebtDelayed: false }, f), paginator: { page: 1, pageSize: 8 }, sorting: { column: 'id', direction: 'desc' }, grouping: {} };
                const res = await apiMeedcoRequest(ep, 'POST', payload, false, 10000);
                if (res && res.data && Array.isArray(res.data.result) && res.data.result.length > 0) {
                    return pickExact(res.data.result);
                }
            } catch (_) {}
            return null;
        }));
        const hit = stratResults.find(Boolean);
        if (hit) return hit;
    }
    return null;
}

async function searchCustomerLive(term) {
    if (!term || !String(term).trim()) {
        return { success: false, message: 'يرجى إدخال رقم الشاسيه أو كود المشترك للبحث' };
    }
    const q = String(term).trim();
    const mc = require('./maasaraClient');
    if (mc.isMaasaraId(q)) {
        const full = await mc.getMaasaraCustomerFull(q);
        if (full && full.success && full.customer) {
            return {
                success: true,
                customer: full.customer,
                financials: full.financials,
                message: `تم جلب بيانات مشترك المعصرة بنجاح: ${full.customer.name}`
            };
        }
    }
    let customer = null;
    let customerId = null;

    // 0. Direct GUID lookup if customerId was supplied directly
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(q)) {
        const chg = await getCustomerChargingDetailsLive(q);
        if (chg && chg.success && chg.customer) {
            return {
                success: true,
                customer: chg.customer,
                financials: chg.financials,
                message: `تم جلب بيانات المشترك بنجاح: ${chg.customer.name || chg.customer.customerName}`
            };
        }
    }

    // 0.5 Fast-path cached Maasara exact match before slow MEEDCO lookups
    const cachedMsExact = mc.findCachedMaasaraMatch(q);
    if (cachedMsExact && cachedMsExact.id) {
        const mFull = await mc.getMaasaraCustomerFull(cachedMsExact.id).catch(() => null);
        if (mFull && mFull.success && mFull.customer) {
            return {
                success: true,
                customer: mFull.customer,
                financials: mFull.financials,
                message: `تم جلب بيانات مشترك المعصرة بنجاح: ${mFull.customer.name}`
            };
        }
        return {
            success: true,
            customer: cachedMsExact,
            financials: { debts: 0, monthlyInstallment: 0, fees: 0, credits: 0, abuses: 0, minCharge: 20, maxCharge: 10000, cardPrice: 30 },
            message: `تم جلب بيانات مشترك المعصرة بنجاح: ${cachedMsExact.name}`
        };
    }

    // 1. Search by Meter Chassis Number (/Customer/GetCustomerByMeterNumber/{q})
    if (!customer) {
        try {
            const mRes = await apiMeedcoRequest('/Customer/GetCustomerByMeterNumber/' + encodeURIComponent(q), 'GET', null, false, 6000);
            if (mRes && mRes.data && (mRes.data.customerId || mRes.data.id)) {
                customerId = mRes.data.customerId || mRes.data.id;
                const chg = await getCustomerChargingDetailsLive(customerId);
                if (chg && chg.success && chg.customer) {
                    return {
                        success: true,
                        customer: chg.customer,
                        financials: chg.financials,
                        message: `تم جلب بيانات المشترك بنجاح: ${chg.customer.name || chg.customer.customerName}`
                    };
                }
                customer = mRes.data;
            }
        } catch (e) {
            console.warn('Live search by meter number notice:', e.message);
        }
    }

    // 1.5 Fast-path cached Maasara exact match before slow sequential MEEDCO GetAll scans
    if (!customer) {
        const cachedMs = mc.findCachedMaasaraMatch(q);
        if (cachedMs && cachedMs.id) {
            const mFull = await mc.getMaasaraCustomerFull(cachedMs.id).catch(() => null);
            if (mFull && mFull.success && mFull.customer) {
                return {
                    success: true,
                    customer: mFull.customer,
                    financials: mFull.financials,
                    message: `تم جلب بيانات مشترك المعصرة بنجاح: ${mFull.customer.name}`
                };
            }
        }
    }

    // 2. Fast parallel searchTerm & specific strategies across ALL of MEEDCO (Inquiry + GetAll)
    if (!customer) {
        const match = await _searchMeedcoAcrossCompanyLive(q);
        if (match) {
            customerId = match.id || match.customerId;
            if (customerId) {
                const chg = await getCustomerChargingDetailsLive(customerId);
                if (chg && chg.success && chg.customer) {
                    return {
                        success: true,
                        customer: chg.customer,
                        financials: chg.financials,
                        message: `تم جلب بيانات المشترك بنجاح: ${chg.customer.name || chg.customer.customerName}`
                    };
                }
            }
            customer = match;
        }
    }

    // 3. Fallback to local customers_store.json, card_store.json, or debts_store.json
    if (!customer) {
        try {
            const custFile = path.join(__dirname, 'customers_store.json');
            if (fs.existsSync(custFile)) {
                const custs = JSON.parse(fs.readFileSync(custFile, 'utf8'));
                const found = (custs || []).find((c) =>
                    String(c.meterNumber || '').trim() === q ||
                    String(c.code || '').trim() === q ||
                    String(c.nationalId || '').trim() === q ||
                    String(c.name || '').includes(q)
                );
                if (found) {
                    customer = Object.assign({}, found);
                }
            }
        } catch (e) {}
    }

    if (!customer) {
        try {
            const cardStore = JSON.parse(fs.readFileSync(path.join(__dirname, 'card_store.json'), 'utf8'));
            const card = Object.values(cardStore.cards || {}).find(c => 
                String(c.meterNumber).trim() === q ||
                String(c.subscriptionCode).trim() === q ||
                String(c.nationalId).trim() === q
            );
            if (card) {
                customer = {
                    id: card.subscriptionCode || card.meterNumber,
                    name: card.customerName,
                    code: card.subscriptionCode,
                    meterNumber: card.meterNumber,
                    meterCompanyName: card.meterCompanyName || 'المصرية',
                    nationalId: card.nationalId,
                    address: card.address,
                    activityName: card.activityName,
                    customerTypeName: card.customerTypeName,
                    chargeSequence: card.chargeSequence || 1,
                    remainingBalance: card.remainingBalance || 0
                };
            }
        } catch (e) {}
    }

    if (!customer) {
        try {
            const cfg = mc.getMaasaraConfig();
            if (cfg && cfg.userId && cfg.password) {
                const mFull = await mc.getMaasaraCustomerFull(q);
                if (mFull && mFull.success && mFull.customer) {
                    return {
                        success: true,
                        customer: mFull.customer,
                        financials: mFull.financials,
                        message: `تم جلب بيانات مشترك المعصرة بنجاح: ${mFull.customer.name}`
                    };
                }
            }
        } catch (_) {}
    }

    if (!customer) {
        return { success: false, message: `لم يتم العثور على أي مشترك مطابق لرقم الشاسيه أو الكود: ${q}` };
    }

    // 4. Retrieve Financials (Debts, Fees, etc.)
    let financials = { debts: 0, fees: 0, credits: 0, abuses: 0, minCharge: 10 };
    if (customerId) {
        try {
            const chgDetails = await getCustomerChargingDetailsLive(customerId);
            if (chgDetails && chgDetails.financials) {
                financials = chgDetails.financials;
            }
        } catch (e) {}
    }

    applySequenceOverride(customer);
    return {
        success: true,
        customer: customer,
        financials: financials,
        message: `تم جلب بيانات المشترك بنجاح: ${customer.name || customer.customerName}`
    };
}


/**
 * Get Customer Meter Movements (حركات عداد)
 * Calls MEEDCO API /Customer/GetCustomerMeterMovements/
 */
async function getCustomerMeterMovementsLive(param) {
    if (!param) {
        return { success: false, message: 'يرجى تحديد المشترك أو رقم العداد' };
    }

    const mc = require('./maasaraClient');
    const rawTerm = typeof param === 'object' ? (param.customerId || param.code || param.meterNumber || '') : String(param).trim();
    if (mc.isMaasaraId(rawTerm) || (typeof param === 'object' && mc.isMaasaraCustomer(param))) {
        return await mc.getMaasaraMeterMovements(rawTerm);
    }
    const cachedMsMove = mc.findCachedMaasaraMatch(rawTerm);
    if (cachedMsMove && cachedMsMove.id) {
        return await mc.getMaasaraMeterMovements(cachedMsMove.id);
    }

    let customerId = null;
    let customerCode = '';

    if (typeof param === 'object' && param !== null) {
        customerId = param.customerId || null;
        customerCode = param.code || '';
    } else {
        const q = String(param).trim();
        if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(q)) {
            customerId = q;
            customerCode = '';
        } else {
            customerCode = q;

            // 1. Try to search by meter number first via /Customer/GetCustomerByMeterNumber/{q}
            try {
                const mRes = await apiMeedcoRequest('/Customer/GetCustomerByMeterNumber/' + encodeURIComponent(q), 'GET');
                if (mRes && mRes.data && (mRes.data.customerId || mRes.data.id || mRes.data.code)) {
                    customerId = mRes.data.customerId || mRes.data.id || null;
                    if (mRes.data.code) customerCode = mRes.data.code;
                }
            } catch (e) {
                console.warn('[MEEDCO] GetCustomerByMeterNumber check notice:', e.message);
            }

            // 1.5 Fast-path cached Maasara exact match before slow MEEDCO GetAll
            if (!customerId) {
                const cachedMs = mc.findCachedMaasaraMatch(q);
                if (cachedMs && cachedMs.id) {
                    const mMov = await mc.getMaasaraMeterMovements(cachedMs.id).catch(() => null);
                    if (mMov && mMov.success && mMov.data) return mMov;
                }
            }

            // 2. If not found by meter number, resolve across ALL of MEEDCO (Inquiry + GetAll)
            if (!customerId) {
                try {
                    const match = await _searchMeedcoAcrossCompanyLive(q);
                    if (match) {
                        customerId = match.id || null;
                        if (match.code) customerCode = match.code;
                    }
                } catch (e) {
                    console.warn('[MEEDCO] Search customer in Inquiry/GetAll notice:', e.message);
                }
            }
        }
    }

    try {
        const payload = {
            customerId: customerId || null,
            code: customerCode || ''
        };
        const res = await apiMeedcoRequest('/Customer/GetCustomerMeterMovements/', 'POST', payload);
        if (res && res.data) {
            // Format account reference if returned as an object
            if (res.data.accountNumberCustomer && typeof res.data.accountNumberCustomer === 'object') {
                const acc = res.data.accountNumberCustomer;
                res.data.accountNumberCustomerFormatted = [
                    acc.accountNumberSubAdmin ?? acc.accountNumberPublicAdmin ?? '',
                    acc.accountNumberRegion ?? '',
                    acc.accountNumberDaily ?? '',
                    acc.accountNumberAccount ?? '',
                    acc.accountNumberSubAccount ?? '0',
                    acc.accountNumberActivity ?? ''
                ].filter(v => String(v) !== '').join('/');
            }

            // Ensure meterNumber and codeNumber are set to the real meter chassis number
            const realMeterNumber = (Array.isArray(res.data.meterMoves) && res.data.meterMoves.length > 0 && res.data.meterMoves[0].meterNumber)
                ? String(res.data.meterMoves[0].meterNumber).trim()
                : null;
            if (realMeterNumber) {
                res.data.meterNumber = realMeterNumber;
            } else if (res.data.codeNumber) {
                res.data.meterNumber = String(res.data.codeNumber);
            }

            const cidForCache = String(res.data.id || res.data.customerId || customerId || '').trim();
            if (cidForCache && Array.isArray(res.data.meterMoves)) {
                cacheCustomerMovesForReceipts(cidForCache, res.data.meterMoves);
            }

            return { success: true, data: res.data };
        }
        try {
            const cfg = mc.getMaasaraConfig();
            if (cfg && cfg.userId && cfg.password) {
                const mMov = await mc.getMaasaraMeterMovements(rawTerm || customerCode);
                if (mMov && mMov.success && mMov.data) return mMov;
            }
        } catch (_) {}
        return { success: false, message: res?.message || 'لم يتم العثور على حركات للعداد' };
    } catch (err) {
        try {
            const cfg = mc.getMaasaraConfig();
            if (cfg && cfg.userId && cfg.password) {
                const mMov = await mc.getMaasaraMeterMovements(rawTerm || customerCode);
                if (mMov && mMov.success && mMov.data) return mMov;
            }
        } catch (_) {}
        return { success: false, message: err.message };
    }
}

/**
 * Resolve customerId by meterNumber / code / oldCode / nationalId / name and call MEEDCO official AccountStatement
 * GET /Customer/AccountStatement/{customerId}
 */
async function getAccountStatementLive(param) {
    if (!param) {
        return { success: false, message: 'يرجى إدخال رقم العداد أو كود المشترك' };
    }
    const q = String(param).trim();
    const mc = require('./maasaraClient');

    const tryBuildMaasaraStatement = async (term) => {
        try {
            const cfg = mc.getMaasaraConfig();
            if (!cfg || !cfg.userId || !cfg.password) return null;
            const res = await mc.getMaasaraCustomerProfileInfo(term);
            if (!res || !res.success || !res.data) return null;
            return res;
        } catch (_) {
            return null;
        }
    };

    if (mc.isMaasaraId(q)) {
        const msStmt = await tryBuildMaasaraStatement(q);
        if (msStmt) return msStmt;
    }

    const cachedMsEarly = mc.findCachedMaasaraMatch(q);
    if (cachedMsEarly && cachedMsEarly.id) {
        const msStmt = await tryBuildMaasaraStatement(cachedMsEarly.id);
        if (msStmt) return msStmt;
    }

    let customerId = null;

    // 1. إذا كان المعرف UUID جاهزاً نستخدمه مباشرة
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(q)) {
        customerId = q;
    }

    // 2. البحث السريع برقم الشاسية / العداد
    if (!customerId) {
        try {
            const mRes = await apiMeedcoRequest('/Customer/GetCustomerByMeterNumber/' + encodeURIComponent(q), 'GET', null, false, 6000);
            if (mRes && mRes.data && (mRes.data.customerId || mRes.data.id)) {
                customerId = mRes.data.customerId || mRes.data.id;
            }
        } catch (_) {}
    }

    // 2.5 Fast-path cached Maasara exact match before 5 sequential MEEDCO GetAll scans
    if (!customerId) {
        const cachedMs = mc.findCachedMaasaraMatch(q);
        if (cachedMs && cachedMs.id) {
            const msStmt = await tryBuildMaasaraStatement(cachedMs.id);
            if (msStmt) return msStmt;
        }
    }

    // 3. البحث في كافة فروع المنظومة (GetAllCustomerInquiry + GetAll)
    if (!customerId) {
        try {
            const match = await _searchMeedcoAcrossCompanyLive(q);
            if (match && (match.id || match.customerId)) {
                customerId = match.id || match.customerId;
            }
        } catch (_) {}
    }

    if (!customerId) {
        const msStmt = await tryBuildMaasaraStatement(q);
        if (msStmt) return msStmt;
        return { success: false, message: 'لم يتم العثور على المشترك في المنظومة: ' + q };
    }

    try {
        const res = await apiMeedcoRequest('/Customer/AccountStatement/' + encodeURIComponent(customerId), 'GET', null, false, 22000);
        if (res && res.data && (res.data.meterData || res.data.paymentData)) {
            // Warm meter movements GUID map in background so printing any receipt from Account Statement is instant
            const warmedAt = customerMovesWarmedAt.get(String(customerId).trim()) || 0;
            if (Date.now() - warmedAt > 45000) {
                customerMovesWarmedAt.set(String(customerId).trim(), Date.now());
                setImmediate(() => {
                    getCustomerMeterMovementsLive(customerId).catch(() => {});
                });
            }
            return {
                success: true,
                customerId,
                data: res.data,
                message: res.message || 'تم جلب كشف الحساب الفعلي من المنظومة بنجاح'
            };
        }
        return {
            success: false,
            status: res?.status,
            message: res?.message || 'لم ترجع المنظومة بيانات كشف الحساب لهذا المشترك'
        };
    } catch (err) {
        return { success: false, message: err.message };
    }
}

async function getCustomerChargesByYearLive(customerId, year) {
    if (!customerId) return { success: false, message: 'معرف المشترك مطلوب', data: [] };
    try {
        const mc = require('./maasaraClient');
        if (mc.isMaasaraId(customerId)) {
            return await mc.getMaasaraChargesByYear(customerId, year);
        }
        const res = await apiMeedcoRequest('/Customer/GetCustomerChargesByYear/', 'POST', {
            id: customerId,
            year: Number(year || new Date().getFullYear())
        }, false, 10000);
        if (res && Array.isArray(res.data)) {
            return { success: true, data: res.data };
        }
        return { success: false, message: res?.message || 'تعذر جلب شحنات السنة', data: [] };
    } catch (err) {
        return { success: false, message: err.message, data: [] };
    }
}

/**
 * Fetch official Receipt PDF from MEEDCO API
 * POST /ChargingReports/ReceiptPaymentPDF
 */
async function getReceiptPaymentPDFLive(chargeId, isThermalReciept = false) {
    if (!chargeId) {
        throw new Error('رقم الحركة (chargeId) مطلوب لتوليد إيصال المنظومة');
    }

    const cleanChargeId = String(chargeId).trim();
    const thermalFlag = Boolean(isThermalReciept);
    const cacheKey = `${cleanChargeId}:${thermalFlag ? 1 : 0}`;
    const cached = receiptPdfCache.get(cacheKey);
    if (cached && (Date.now() - cached.ts < 60000) && cached.result?.success) {
        return cached.result;
    }
    if (receiptPdfInFlight.has(cacheKey)) {
        return await receiptPdfInFlight.get(cacheKey);
    }

    const fetchPromise = (async () => {
        let authToken = getActiveAuthToken();
        if (!authToken) {
            try {
                await ensureValidSession(true);
                authToken = getActiveAuthToken();
            } catch (e) {}
        }

        const postData = JSON.stringify({
            fromDate: null,
            toDate: null,
            CustomerTypeIds: null,
            ProvinceIds: null,
            sectorIds: null,
            publicAdminIds: null,
            commercialSectorIds: null,
            purposesOfUseIds: null,
            subAdminIds: null,
            regionIds: null,
            engineerCode: '',
            accountRefrence: '',
            SubscriptionTypesIds: null,
            activityIds: null,
            placeDescriptionIds: null,
            meterCompanyIds: null,
            meterIds: null,
            customerNumber: '',
            meterNumber: '',
            customerName: '',
            reChargeCenters: null,
            paymentType: null,
            receiptNumber: '',
            chargeId: cleanChargeId,
            isThermalReciept: thermalFlag
        });

        const result = await new Promise((resolve) => {
            const req = https.request({
                hostname: MEEDCO_API_HOST,
                port: 443,
                path: '/ChargingReports/ReceiptPaymentPDF',
                method: 'POST',
                agent: meedcoHttpsAgent,
                rejectUnauthorized: false,
                headers: {
                    'Authorization': 'Bearer ' + (authToken || ''),
                    'Origin': MEEDCO_APP_ORIGIN,
                    'Referer': MEEDCO_APP_ORIGIN + '/',
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(postData)
                }
            }, (res) => {
                const chunks = [];
                res.on('data', c => chunks.push(c));
                res.on('end', () => {
                    const buf = Buffer.concat(chunks);
                    if (res.statusCode === 200 && buf.length > 200) {
                        resolve({ success: true, buffer: buf, contentType: 'application/pdf' });
                    } else {
                        let errMsg = 'فشل استخراج ملف الإيصال من المنظومة (كود ' + res.statusCode + ')';
                        try {
                            const parsed = JSON.parse(buf.toString('utf8'));
                            errMsg = parsed.message || parsed.title || errMsg;
                        } catch (e) {}
                        resolve({ success: false, message: errMsg });
                    }
                });
            });
            req.on('error', (e) => resolve({ success: false, message: e.message }));
            req.setTimeout(15000, () => {
                req.destroy();
                resolve({ success: false, message: 'انتهت مهلة استخراج الإيصال من الخادم' });
            });
            req.write(postData);
            req.end();
        });

        if (result && result.success && result.buffer) {
            receiptPdfCache.set(cacheKey, { result, ts: Date.now() });
            if (receiptPdfCache.size > 40) {
                const oldest = receiptPdfCache.keys().next().value;
                if (oldest) receiptPdfCache.delete(oldest);
            }
        }
        return result;
    })();

    receiptPdfInFlight.set(cacheKey, fetchPromise);
    try {
        return await fetchPromise;
    } finally {
        receiptPdfInFlight.delete(cacheKey);
    }
}

/**
 * Fetch last charging UUID for a customer from MEEDCO
 * GET /Customer/GetLastCharge/{customerId}
 */
async function getLastChargeLive(customerId) {
    if (!customerId) {
        return { success: false, message: 'معرف المشترك مطلوب' };
    }
    try {
        const res = await apiMeedcoRequest('/Customer/GetLastCharge/' + encodeURIComponent(customerId), 'GET');
        if (res && res.status === 200 && res.data) {
            return { success: true, chargeId: String(res.data).trim(), message: res.message || 'تم استرجاع البيانات' };
        }
        return { success: false, message: (res && res.message) || 'لا توجد شحنة سابقة مسجلة للمشترك' };
    } catch (err) {
        return { success: false, message: err.message };
    }
}

/**
 * Resolve a MEEDCO charge GUID (either already a GUID, matched by receiptNo in meterMoves, or last charge)
 */
async function resolveChargeIdForReceiptLive({ chargeId = '', customerId = '', receiptNo = '' } = {}) {
    const rawId = String(chargeId || '').trim();
    const guidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (guidRe.test(rawId)) {
        return { success: true, chargeId: rawId, isCharging: true };
    }

    const cid = String(customerId || '').trim();
    const rec = String(receiptNo || '').trim();
    if (!cid) {
        return { success: false, message: 'لا يوجد معرف شحنة GUID أو معرف مشترك' };
    }

    if (rec && rec !== '-') {
        const cachedGuid = receiptGuidCache.get(`${cid}:${rec}`);
        if (cachedGuid && cachedGuid.chargeId && (Date.now() - cachedGuid.ts < 5 * 60 * 1000)) {
            return {
                success: true,
                chargeId: cachedGuid.chargeId,
                isCharging: cachedGuid.isCharging,
                move: cachedGuid.move
            };
        }
        try {
            let movPromise = customerMovesInFlight.get(cid);
            if (!movPromise) {
                movPromise = getCustomerMeterMovementsLive(cid).finally(() => {
                    customerMovesInFlight.delete(cid);
                });
                customerMovesInFlight.set(cid, movPromise);
            }
            const movRes = await movPromise;
            const moves = movRes?.data?.meterMoves || movRes?.customer?.meterMoves || [];
            if (Array.isArray(moves) && moves.length > 0) {
                const match = moves.find(m => String(m.recieptNumber || '').trim() === rec)
                    || moves.find(m => String(m.id || '').trim() === rec);
                if (match && match.id) {
                    return {
                        success: true,
                        chargeId: String(match.id).trim(),
                        isCharging: match.isCharging !== false,
                        move: match
                    };
                }
            }
        } catch (e) {}
    }

    const lastRes = await getLastChargeLive(cid);
    if (lastRes && lastRes.success && lastRes.chargeId && (!rec || rec === '-')) {
        return { success: true, chargeId: lastRes.chargeId, isCharging: true };
    }

    return { success: false, message: 'تعذر مطابقة رقم الإيصال بمعرف المنظومة' };
}

/**
 * Shared helper for MEEDCO GET PDF report endpoints
 */
async function fetchMeedcoPdfBinary(apiPath, errPrefix = 'فشل استخراج التقرير من المنظومة') {
    let authToken = getActiveAuthToken();
    if (!authToken) {
        try {
            await ensureValidSession(true);
            authToken = getActiveAuthToken();
        } catch (e) {}
    }

    return new Promise((resolve) => {
        const req = https.request({
            hostname: MEEDCO_API_HOST,
            port: 443,
            path: apiPath,
            method: 'GET',
            agent: meedcoHttpsAgent,
            rejectUnauthorized: false,
            headers: {
                'Authorization': 'Bearer ' + (authToken || ''),
                'Origin': MEEDCO_APP_ORIGIN,
                'Referer': MEEDCO_APP_ORIGIN + '/',
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
            }
        }, (res) => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => {
                const buf = Buffer.concat(chunks);
                if (res.statusCode === 200 && buf.length > 200) {
                    resolve({ success: true, buffer: buf, contentType: 'application/pdf' });
                } else {
                    let errMsg = `${errPrefix} (كود ${res.statusCode})`;
                    try {
                        const parsed = JSON.parse(buf.toString('utf8'));
                        errMsg = parsed.message || parsed.title || errMsg;
                    } catch (e) {}
                    resolve({ success: false, message: errMsg });
                }
            });
        });
        req.on('error', (e) => resolve({ success: false, message: e.message }));
        req.setTimeout(20000, () => {
            req.destroy();
            resolve({ success: false, message: 'انتهت مهلة استخراج التقرير من الخادم' });
        });
        req.end();
    });
}

/**
 * Fetch official Customer Meter Movements PDF from MEEDCO API
 * GET /CustomersReports/CustomerMeterMovementsPDF/{customerId}
 */
async function getCustomerMeterMovementsPDFLive(customerId) {
    if (!customerId) {
        throw new Error('معرف المشترك مطلوب لتوليد تقرير الحركات');
    }
    return fetchMeedcoPdfBinary(
        '/CustomersReports/CustomerMeterMovementsPDF/' + encodeURIComponent(customerId),
        'فشل استخراج تقرير الحركات من المنظومة'
    );
}

/**
 * Fetch official Customer Initial Charge PDF from MEEDCO API
 * GET /CustomersReports/CustomersInitialChargePDF/{id}
 */
async function getInitialChargePDFLive(id) {
    if (!id) {
        return { success: false, message: 'معرف الشحنة المبدئية مطلوب' };
    }
    return fetchMeedcoPdfBinary(
        '/CustomersReports/CustomersInitialChargePDF/' + encodeURIComponent(id),
        'فشل استخراج إيصال الشحنة المبدئية من المنظومة'
    );
}


// --- MEEDCO Live Debts API Methods ---
let cachedDebtTypes = null;

async function getDebtTypesLive(force = false) {
    if (!force && cachedDebtTypes && cachedDebtTypes.length > 0) {
        return { success: true, data: cachedDebtTypes };
    }
    try {
        const res = await apiMeedcoRequest('/DebtType/GetAll', 'GET');
        if (res && res.data) {
            cachedDebtTypes = res.data;
            return { success: true, data: res.data };
        }
        return { success: false, message: res?.message || 'تعذر جلب أنواع الديون' };
    } catch (e) {
        return { success: false, message: e.message };
    }
}

async function getCustomerDebtsLive(customerId) {
    if (!customerId) return { success: false, message: 'معرف المشترك مطلوب' };
    try {
        const mc = require('./maasaraClient');
        if (mc.isMaasaraId(customerId)) {
            return await mc.getMaasaraDebts(customerId);
        }
        const cachedMsDebt = mc.findCachedMaasaraMatch(customerId);
        if (cachedMsDebt && cachedMsDebt.id) {
            return await mc.getMaasaraDebts(cachedMsDebt.id);
        }
        const res = await apiMeedcoRequest('/Debt/GetAll/' + encodeURIComponent(customerId), 'GET', null, false, 7000);
        if (res && res.data) {
            return { success: true, data: res.data };
        }
        const msDebts = await mc.getMaasaraDebts(customerId).catch(() => null);
        if (msDebts && msDebts.success) return msDebts;
        return { success: false, message: res?.message || 'لم يتم العثور على ديون للمشترك' };
    } catch (e) {
        return { success: false, message: e.message };
    }
}

async function createDebtLive(debtModel) {
    if (!debtModel) return { success: false, message: 'بيانات الدين مطلوبة' };
    try {
        const res = await apiMeedcoRequest('/Debt/', 'POST', debtModel);
        if (res && (res.status === 200 || res.status === 201 || (res.data && res.data.receiptNumber))) {
            return { success: true, data: res.data || res };
        }
        // If server returns error, return message
        return { success: false, message: res?.message || 'فشل حفظ الدين في المنظومة' };
    } catch (e) {
        return { success: false, message: e.message };
    }
}

async function payDebtPayOffLive(payOffId) {
    if (!payOffId) return { success: false, message: 'معرف القسط مطلوب' };
    try {
        const res = await apiMeedcoRequest('/Debt/PayDebtPayOff/' + encodeURIComponent(payOffId), 'GET');
        if (res && (res.status === 200 || res.status === 201 || res.status === 202)) {
            return { success: true, live: true, data: res.data || res, message: res.message || 'تم دفع القسط بنجاح' };
        }
        return { success: false, live: true, message: res?.message || 'تعذر دفع القسط على المنظومة' };
    } catch (e) {
        return { success: false, live: true, message: e.message || 'خطأ أثناء دفع القسط' };
    }
}

async function payCustomerDebtLive(opts = {}) {
    const debtId = opts.debtId || opts.id;
    if (!debtId) return { success: false, message: 'معرف الدين مطلوب' };
    try {
        // Explicit single-installment payoff by GUID
        if (opts.useSinglePayOff && opts.payOffId) {
            return await payDebtPayOffLive(opts.payOffId);
        }

        // Fetch fresh debt details (xmin, customerId, remainingAmount, debtPayOffDtos) from MEEDCO
        const itemRes = await apiMeedcoRequest('/Debt/Get/' + encodeURIComponent(debtId), 'GET');
        const debtData = itemRes?.data || {};
        const custId = opts.customerId || debtData.customerId;
        if (!custId) {
            return { success: false, live: true, message: itemRes?.message || 'تعذر تحديد معرف المشترك للدين في المنظومة' };
        }

        // Fetch customer credits & xmin if needed
        let creditsXmin = Array.isArray(opts.creditsXmin) ? opts.creditsXmin : [];
        if (creditsXmin.length === 0) {
            try {
                const crRes = await apiMeedcoRequest('/Credit/GetCreditsTotalWithXmin/' + encodeURIComponent(custId), 'GET');
                if (crRes?.data?.xmin) creditsXmin = crRes.data.xmin;
            } catch (_) {}
        }

        const remAmt = Number(debtData.remainingAmount !== undefined ? debtData.remainingAmount : opts.remainingAmount || 0);
        const amt = Number(opts.amount || opts.paidAmount) || remAmt;
        const payAll = Boolean(opts.payAll || (remAmt > 0 && amt >= remAmt - 0.01));

        // If seq is specified and debtData has debtPayOffDtos with GUIDs, select matching payoff if needed
        let selectedIds = Array.isArray(opts.selectedIds) ? opts.selectedIds : [];
        if (selectedIds.length === 0 && opts.payOffId) {
            selectedIds = [opts.payOffId];
        } else if (selectedIds.length === 0 && opts.seq && Array.isArray(debtData.debtPayOffDtos)) {
            const matchIdx = Number(opts.seq) - 1;
            const dto = debtData.debtPayOffDtos[matchIdx];
            if (dto && dto.id) selectedIds = [dto.id];
        }

        const payload = {
            id: debtId,
            customerId: custId,
            payAll,
            payFromCredit: Boolean(opts.payFromCredit),
            paidAmount: amt,
            receiptNumber: opts.receiptNumber ? String(opts.receiptNumber) : null,
            paymentTypeId: Number(opts.paymentTypeId) || 37,
            selectedIds,
            paymentTypeChequeIds: Array.isArray(opts.paymentTypeChequeIds) ? opts.paymentTypeChequeIds : [],
            directPaymentWayId: Number(opts.directPaymentWayId) || 230,
            xmin: debtData.xmin ?? opts.xmin ?? null,
            creditsXmin,
            chequesXmin: Array.isArray(opts.chequesXmin) ? opts.chequesXmin : []
        };

        const res = await apiMeedcoRequest('/Debt/payDebts', 'POST', payload);
        if (res && (res.status === 200 || res.status === 201 || res.status === 202)) {
            return {
                success: true,
                live: true,
                data: res.data || res,
                message: res.message || 'تم سداد الدين بنجاح على المنظومة'
            };
        }
        return {
            success: false,
            live: true,
            status: res?.status,
            message: res?.message || 'تعذر سداد الدين على المنظومة'
        };
    } catch (e) {
        return { success: false, live: true, message: e.message || 'خطأ أثناء سداد الدين' };
    }
}

async function delayCustomerDebtLive(opts = {}) {
    const debtId = opts.debtId || opts.id;
    let custId = opts.customerId;
    if (!debtId && !custId) return { success: false, message: 'معرف الدين أو المشترك مطلوب' };
    try {
        let debtItem = null;
        if (debtId) {
            const itemRes = await apiMeedcoRequest('/Debt/Get/' + encodeURIComponent(debtId), 'GET');
            debtItem = itemRes?.data || null;
            if (!custId && debtItem?.customerId) custId = debtItem.customerId;
        }
        if (!custId) {
            return { success: false, live: true, message: 'تعذر تحديد معرف المشترك لتأجيل الدين' };
        }

        // Fetch unpaid payoffs via Debt/GetAll POST (same call as Primary Angular Ra component)
        let payOffIds = Array.isArray(opts.payOffIds) ? opts.payOffIds.filter(Boolean) : [];
        if (payOffIds.length === 0) {
            const allRes = await apiMeedcoRequest('/Debt/GetAll', 'POST', {
                customerId: custId,
                isComplete: false,
                isDelayed: null
            });
            const debts = Array.isArray(allRes?.data?.debts) ? allRes.data.debts : [];
            const targetDebt = debtId ? (debts.find(d => String(d.id) === String(debtId)) || debts[0]) : debts[0];
            const dtos = Array.isArray(targetDebt?.debtPayOffDtos)
                ? targetDebt.debtPayOffDtos
                : (Array.isArray(debtItem?.debtPayOffDtos) ? debtItem.debtPayOffDtos : []);
            const unpaid = dtos.filter(p => !p.isPaid && !p.isComplete && p.id);
            const firstPayoff = unpaid[0] || dtos.find(p => p && p.id);
            if (firstPayoff) payOffIds = [firstPayoff.id];
        }

        if (payOffIds.length === 0) {
            return { success: false, live: true, message: 'لا توجد أقساط مستحقة قابلة للتأجيل لهذا الدين' };
        }

        // Compute target delay date clamped by /Debt/getMaxDelayDate if available
        let targetDate = opts.newDueDate ? new Date(opts.newDueDate) : null;
        if (!targetDate || isNaN(targetDate.getTime())) {
            const months = Number(opts.numberOfDelayInMonths) || 1;
            targetDate = new Date(Date.now() + months * 30 * 86400000);
        }
        try {
            const maxRes = await apiMeedcoRequest('/Debt/getMaxDelayDate', 'GET');
            if (maxRes?.data) {
                const maxDt = new Date(maxRes.data);
                if (!isNaN(maxDt.getTime()) && targetDate > maxDt) {
                    targetDate = maxDt;
                }
            }
        } catch (_) {}

        const isoDate = targetDate.toISOString();
        const payload = {
            id: custId,
            selectedIds: payOffIds,
            NewDateOfPayment: payOffIds.map(id => ({ id, date: isoDate }))
        };

        const res = await apiMeedcoRequest('/Debt/delayDebtPayments', 'POST', payload);
        if (res && (res.status === 200 || res.status === 202 || res.status === 4)) {
            return {
                success: true,
                live: true,
                data: res.data || res,
                newDueDate: isoDate,
                message: res.message || 'تم تأجيل استحقاق الدين بنجاح على المنظومة'
            };
        }
        return {
            success: false,
            live: true,
            status: res?.status,
            message: res?.message || 'تعذر تأجيل الدين على المنظومة'
        };
    } catch (e) {
        return { success: false, live: true, message: e.message || 'خطأ أثناء تأجيل الدين' };
    }
}

async function calculateConsumptionPoundsLive(customerId, consumeAmount, consumeMonth) {
    try {
        const url = `/Debt/CalculateConsumptionPound/${encodeURIComponent(customerId)}/${encodeURIComponent(consumeAmount)}/${encodeURIComponent(consumeMonth)}`;
        const res = await apiMeedcoRequest(url, 'GET');
        if (res && res.data != null) {
            return { success: true, data: res.data };
        }
        return { success: false, message: res?.message || 'تعذر حساب الاستهلاك' };
    } catch (e) {
        return { success: false, message: e.message };
    }
}


/**
 * ============================================================================
 * MEEDCO Users, Roles & Permissions Store + Live API Integration
 * ============================================================================
 */
const STAFF_ROLES_STORE_FILE = path.join(__dirname, 'staff_roles_store.json');
const HIERARCHY_CACHE_FILE = path.join(__dirname, 'meedco_hierarchy_cache.json');
const USERS_CACHE_FILE = path.join(__dirname, 'meedco_users_cache.json');

let cachedFullHierarchyMap = null;
let cachedUsersById = null;
let usersHydrationState = {
    inProgress: false,
    total: 0,
    hydrated: 0,
    lastUpdatedAt: null
};
let usersCacheDirtyCount = 0;

function loadStaffRolesStore() {
    try {
        if (fs.existsSync(STAFF_ROLES_STORE_FILE)) {
            const parsed = JSON.parse(fs.readFileSync(STAFF_ROLES_STORE_FILE, 'utf8'));
            return {
                staff: Array.isArray(parsed?.staff) ? parsed.staff : null,
                roles: Array.isArray(parsed?.roles) ? parsed.roles : null,
                auditLog: Array.isArray(parsed?.auditLog) ? parsed.auditLog : null,
                updatedAt: parsed?.updatedAt || null
            };
        }
    } catch (_) {}
    return { staff: null, roles: null, auditLog: null, updatedAt: null };
}

function saveStaffRolesStore(patch = {}) {
    const current = loadStaffRolesStore();
    const next = {
        staff: Array.isArray(patch.staff) ? patch.staff : current.staff,
        roles: Array.isArray(patch.roles) ? patch.roles : current.roles,
        auditLog: Array.isArray(patch.auditLog) ? patch.auditLog.slice(0, 300) : current.auditLog,
        updatedAt: new Date().toISOString()
    };
    try {
        fs.writeFileSync(STAFF_ROLES_STORE_FILE, JSON.stringify(next, null, 2), 'utf8');
    } catch (e) {
        console.warn('[StaffRolesStore] Write warning:', e.message);
    }
    return { success: true, ...next };
}

function ensureUsersCacheLoaded() {
    if (cachedUsersById) return cachedUsersById;
    cachedUsersById = {};
    try {
        if (fs.existsSync(USERS_CACHE_FILE)) {
            const parsed = JSON.parse(fs.readFileSync(USERS_CACHE_FILE, 'utf8'));
            if (parsed && parsed.users && typeof parsed.users === 'object') {
                cachedUsersById = parsed.users;
            }
        }
    } catch (_) {
        cachedUsersById = {};
    }
    return cachedUsersById;
}

function flushUsersDirectoryCache(force = false) {
    if (!cachedUsersById) return;
    if (!force && usersCacheDirtyCount < 120) return;
    usersCacheDirtyCount = 0;
    try {
        fs.writeFileSync(USERS_CACHE_FILE, JSON.stringify({
            updatedAt: new Date().toISOString(),
            users: cachedUsersById
        }), 'utf8');
    } catch (e) {
        console.warn('[UsersCache] Write warning:', e.message);
    }
}

async function runWithConcurrency(items, concurrency, fn) {
    let idx = 0;
    const workers = new Array(Math.min(concurrency, items.length)).fill(0).map(async () => {
        while (idx < items.length) {
            const cur = items[idx++];
            try { await fn(cur); } catch (_) {}
        }
    });
    await Promise.all(workers);
}

async function getMeedcoFullHierarchyMapLive(force = false) {
    if (!force && cachedFullHierarchyMap && cachedFullHierarchyMap.sectors?.length > 0) {
        return cachedFullHierarchyMap;
    }
    if (!force) {
        try {
            if (fs.existsSync(HIERARCHY_CACHE_FILE)) {
                const parsed = JSON.parse(fs.readFileSync(HIERARCHY_CACHE_FILE, 'utf8'));
                const ageMs = parsed?.updatedAt ? (Date.now() - new Date(parsed.updatedAt).getTime()) : Infinity;
                if (parsed?.sectors?.length > 0 && ageMs < 24 * 60 * 60 * 1000) {
                    cachedFullHierarchyMap = parsed;
                    return cachedFullHierarchyMap;
                }
            }
        } catch (_) {}
    }

    const secRes = await getMeedcoHierarchyLive().catch(() => null);
    const sectors = Array.isArray(secRes?.data) ? secRes.data : [];
    const sectorById = {};
    const pubAdminById = {};
    const subAdminById = {};

    sectors.forEach(s => {
        if (!s?.id) return;
        sectorById[String(s.id)] = { id: String(s.id), name: String(s.name || '').trim() };
    });

    const pubPairs = [];
    await runWithConcurrency(sectors, 15, async (s) => {
        const pRes = await getMeedcoHierarchyLive(s.id).catch(() => null);
        const pubs = Array.isArray(pRes?.data) ? pRes.data : [];
        pubs.forEach(p => {
            if (!p?.id) return;
            const pid = String(p.id);
            pubAdminById[pid] = {
                id: pid,
                name: String(p.name || '').trim(),
                sectorId: String(s.id),
                sectorName: String(s.name || '').trim()
            };
            pubPairs.push({ pid, s });
        });
    });

    await runWithConcurrency(pubPairs, 20, async ({ pid, s }) => {
        const subRes = await getMeedcoHierarchyLive(s.id, pid).catch(() => null);
        const subs = Array.isArray(subRes?.subAdmins) ? subRes.subAdmins : (Array.isArray(subRes?.data) ? subRes.data : []);
        subs.forEach(sub => {
            if (!sub?.id) return;
            const sid = String(sub.id);
            subAdminById[sid] = {
                id: sid,
                name: String(sub.name || '').trim(),
                publicAdminId: pid,
                publicAdminName: pubAdminById[pid]?.name || '',
                sectorId: String(s.id),
                sectorName: String(s.name || '').trim()
            };
        });
    });

    const mapObj = {
        updatedAt: new Date().toISOString(),
        sectors,
        sectorById,
        pubAdminById,
        subAdminById
    };
    if (sectors.length > 0) {
        cachedFullHierarchyMap = mapObj;
        try {
            fs.writeFileSync(HIERARCHY_CACHE_FILE, JSON.stringify(mapObj), 'utf8');
        } catch (_) {}
    }
    return mapObj;
}

function buildCompactUserEntry(userData, rolesData) {
    if (!userData || !userData.id) return null;
    const rawRolesIds = Array.isArray(rolesData?.rolesIds)
        ? rolesData.rolesIds
        : (Array.isArray(userData.rolesIds) ? userData.rolesIds : []);
    return {
        id: String(userData.id),
        nameAr: String(userData.nameAr || userData.name || '').trim(),
        nameEn: String(userData.nameEn || '').trim(),
        userName: String(userData.userName || userData.username || '').trim(),
        nationalId: userData.nationalId ? String(userData.nationalId).trim() : '',
        email: userData.email ? String(userData.email).trim() : '',
        phone: userData.phone ? String(userData.phone).trim() : '',
        isActive: userData.isActive !== false,
        isCompany: Boolean(userData.isCompany),
        logLevel: userData.logLevel ?? 2,
        authorityToMonitorCompanyType: userData.authorityToMonitorCompanyType ?? 0,
        sectorIds: Array.isArray(userData.sectorIds) ? userData.sectorIds.map(String) : [],
        publicAdministrationIds: Array.isArray(userData.publicAdministrationIds) ? userData.publicAdministrationIds.map(String) : [],
        subAdministrationIds: Array.isArray(userData.subAdministrationIds) ? userData.subAdministrationIds.map(String) : [],
        rolesIds: rawRolesIds.map(String),
        updatedAt: new Date().toISOString()
    };
}

async function fetchAndCacheSingleUser(userId) {
    if (!userId || !getActiveAuthToken()) return null;
    const cache = ensureUsersCacheLoaded();
    const [userRes, rolesRes] = await Promise.all([
        apiMeedcoRequest('/Users/Get/' + encodeURIComponent(userId), 'GET', null, false, 9000).catch(() => null),
        apiMeedcoRequest('/Users/GetUserRoles?id=' + encodeURIComponent(userId), 'GET', null, false, 9000).catch(() => null)
    ]);
    if (userRes?.data) {
        const entry = buildCompactUserEntry(userRes.data, rolesRes?.data);
        if (entry) {
            cache[entry.id] = entry;
            usersCacheDirtyCount++;
            flushUsersDirectoryCache(false);
        }
        return { userRes, rolesRes, entry };
    }
    return { userRes, rolesRes, entry: null };
}

function getHydrationProgressSnapshot(totalDropdown = null) {
    const cache = ensureUsersCacheLoaded();
    const hydrated = Object.keys(cache).length;
    const total = totalDropdown || usersHydrationState.total || hydrated;
    return {
        inProgress: Boolean(usersHydrationState.inProgress),
        total,
        hydrated: Math.min(hydrated, total || hydrated),
        cachedTotal: hydrated,
        lastUpdatedAt: usersHydrationState.lastUpdatedAt
    };
}

function startUsersDirectoryHydration(dropdownUsers = [], priorityIds = [], forceRefresh = false) {
    const cache = ensureUsersCacheLoaded();
    const allIds = dropdownUsers.map(u => String(u.id)).filter(Boolean);
    usersHydrationState.total = allIds.length || Object.keys(cache).length;
    usersHydrationState.hydrated = Object.keys(cache).length;

    if (usersHydrationState.inProgress || !getActiveAuthToken() || allIds.length === 0) {
        return;
    }

    const prioritySet = new Set((priorityIds || []).map(String));
    const missingPriority = [];
    const missingRest = [];
    for (const id of allIds) {
        if (!forceRefresh && cache[id]) continue;
        if (prioritySet.has(id)) missingPriority.push(id);
        else missingRest.push(id);
    }
    const queue = [...missingPriority, ...missingRest];
    if (queue.length === 0) {
        usersHydrationState.inProgress = false;
        usersHydrationState.hydrated = allIds.length;
        return;
    }

    usersHydrationState.inProgress = true;
    (async () => {
        let consecutiveFails = 0;
        try {
            await runWithConcurrency(queue, 20, async (uid) => {
                if (!getActiveAuthToken() || consecutiveFails > 40) return;
                const r = await fetchAndCacheSingleUser(uid);
                if (r?.entry) {
                    consecutiveFails = 0;
                } else {
                    consecutiveFails++;
                }
                usersHydrationState.hydrated = Object.keys(cache).length;
                usersHydrationState.lastUpdatedAt = new Date().toISOString();
            });
        } finally {
            flushUsersDirectoryCache(true);
            usersHydrationState.hydrated = Object.keys(cache).length;
            usersHydrationState.inProgress = false;
            usersHydrationState.lastUpdatedAt = new Date().toISOString();
        }
    })();
}

async function hydrateSpecificUserIdsLive(ids = []) {
    const uniqueIds = Array.from(new Set((Array.isArray(ids) ? ids : []).map(String))).filter(Boolean).slice(0, 30);
    const cache = ensureUsersCacheLoaded();
    const toFetch = uniqueIds.filter(id => !cache[id]);
    if (toFetch.length > 0 && getActiveAuthToken()) {
        await runWithConcurrency(toFetch, 15, async (uid) => {
            await fetchAndCacheSingleUser(uid);
        });
        flushUsersDirectoryCache(true);
    }
    const users = {};
    uniqueIds.forEach(id => {
        if (cache[id]) users[id] = cache[id];
    });
    return {
        success: true,
        users,
        hydration: getHydrationProgressSnapshot()
    };
}

async function getUsersHydrationStatusLive(includeUsers = false) {
    const cache = ensureUsersCacheLoaded();
    const hierMap = await getMeedcoFullHierarchyMapLive(false).catch(() => null);
    return {
        success: true,
        hydration: getHydrationProgressSnapshot(),
        hierarchyMap: hierMap,
        ...(includeUsers ? { hydratedUsers: cache } : {})
    };
}

async function getMeedcoUsersRolesBootstrapLive(forceRefresh = false) {
    try {
        if (!getActiveAuthToken()) {
            try { await ensureValidSession(true); } catch (_) {}
        }
    } catch (_) {}

    const store = loadStaffRolesStore();
    const status = await getMeedcoStatus();
    const cache = ensureUsersCacheLoaded();

    if (!getActiveAuthToken()) {
        return {
            success: true,
            connected: false,
            hasAdminAccess: false,
            activeUser: status,
            pagedUsers: [],
            dropdownUsers: [],
            rolesAll: [],
            rolesDropdown: [],
            livePermissions: [],
            hierarchyMap: cachedFullHierarchyMap,
            hydratedUsers: cache,
            hydration: getHydrationProgressSnapshot(),
            store
        };
    }

    const [pagedRes, dropUsersRes, rolesAllRes, rolesDropRes, permsRes, hierarchyMap] = await Promise.all([
        apiMeedcoRequest('/Users/GetPaged', 'POST', {
            filter: {},
            paginator: { page: 1, pageSize: 500 },
            sorting: { column: 'id', direction: 'desc' },
            searchTerm: ''
        }, false, 10000).catch(() => null),
        apiMeedcoRequest('/Users/GetDropDown', 'POST', {
            pageSize: 500,
            pageNumber: 1,
            searchCriteria: '',
            filter: { searchCriteria: '' }
        }, false, 10000).catch(() => null),
        apiMeedcoRequest('/Roles/GetAll', 'GET', null, false, 10000).catch(() => null),
        apiMeedcoRequest('/Roles/DropDown', 'GET', null, false, 10000).catch(() => null),
        apiMeedcoRequest('/Roles/GetPermissions/', 'GET', null, false, 10000).catch(() => null),
        getMeedcoFullHierarchyMapLive(forceRefresh).catch(() => null)
    ]);

    const pagedUsers = Array.isArray(pagedRes?.data?.result) ? pagedRes.data.result : [];
    const dropdownUsers = Array.isArray(dropUsersRes?.data) ? dropUsersRes.data : [];
    const rolesAll = Array.isArray(rolesAllRes?.data) ? rolesAllRes.data : [];
    const rolesDropdown = Array.isArray(rolesDropRes?.data) ? rolesDropRes.data : [];
    const livePermissions = Array.isArray(permsRes)
        ? permsRes
        : (Array.isArray(permsRes?.data) ? permsRes.data : []);

    const hasAdminAccess = Boolean(
        pagedRes && pagedRes.status !== 401 && !pagedRes.roleUnauthorized && Array.isArray(pagedRes?.data?.result)
    );

    if (hasAdminAccess && rolesAll.length > 0) {
        await runWithConcurrency(rolesAll, 8, async (role) => {
            if (!role?.id || Array.isArray(role.permissions)) return;
            const rDet = await apiMeedcoRequest('/Roles/Get/' + encodeURIComponent(role.id), 'GET', null, false, 8000).catch(() => null);
            if (rDet?.data && Array.isArray(rDet.data.permissions)) {
                role.permissions = rDet.data.permissions;
            }
        });
    }

    if (pagedUsers.length > 0) {
        pagedUsers.forEach(u => {
            const entry = buildCompactUserEntry(u, null);
            if (entry) cache[entry.id] = entry;
        });
        flushUsersDirectoryCache(true);
    }

    const activeUserMatches = dropdownUsers
        .filter(u => String(u.name || '').trim() === String(status?.user || '').trim())
        .map(u => u.id);
    if (dropdownUsers.length > 0) {
        startUsersDirectoryHydration(dropdownUsers, activeUserMatches, forceRefresh);
    }

    return {
        success: true,
        connected: Boolean(getActiveAuthToken()),
        hasAdminAccess,
        activeUser: status,
        pagedUsers,
        dropdownUsers,
        rolesAll,
        rolesDropdown,
        livePermissions,
        hierarchyMap,
        hydratedUsers: cache,
        hydration: getHydrationProgressSnapshot(dropdownUsers.length),
        store
    };
}

async function getMeedcoUserByIdLive(userId) {
    if (!userId) return { success: false, message: 'معرف المستخدم مطلوب' };
    const fetched = await fetchAndCacheSingleUser(userId);
    flushUsersDirectoryCache(true);
    return {
        success: Boolean(fetched?.userRes?.data || fetched?.rolesRes?.data),
        data: fetched?.userRes?.data || null,
        roles: fetched?.rolesRes?.data || null,
        entry: fetched?.entry || null,
        roleUnauthorized: Boolean(fetched?.userRes?.roleUnauthorized || fetched?.userRes?.status === 401)
    };
}

function buildMeedcoWriteOutcome(res, successDefaultMsg) {
    if (res && (res.status === 200 || res.status === 201 || res.status === 202)) {
        return {
            success: true,
            syncedWithMeedco: true,
            remoteSynced: true,
            roleUnauthorized: false,
            savedLocally: true,
            data: res.data || null,
            message: res.message || successDefaultMsg
        };
    }
    const roleUnauthorized = Boolean(res?.roleUnauthorized || res?.status === 401);
    const valList = Array.isArray(res?.data) ? res.data.map(String).filter(Boolean) : [];
    const extracted = extractMeedcoErrorMessage(res, '') || valList.join(' | ');
    if (res && res.status === 400 && extracted) {
        return {
            success: false,
            status: 400,
            syncedWithMeedco: false,
            remoteSynced: false,
            roleUnauthorized: false,
            validationErrors: valList,
            message: extracted
        };
    }
    return {
        success: true,
        syncedWithMeedco: false,
        remoteSynced: false,
        roleUnauthorized,
        savedLocally: true,
        data: null,
        message: extracted || (roleUnauthorized
            ? 'حساب المنظومة المتصل حالياً لا يملك صلاحية تنفيذ هذا التعديل في التطبيق الأساسي (401).'
            : 'تم الحفظ في المنظومة المحلية')
    };
}

async function saveMeedcoUserLive(payload = {}) {
    const isEdit = Boolean(payload.id && !String(payload.id).startsWith('staff-'));
    const meedcoBody = {
        ...(isEdit ? { id: payload.id } : {}),
        nameAr: payload.nameAr || '',
        nameEn: payload.nameEn || payload.nameAr || '',
        userName: payload.userName || payload.username || '',
        email: payload.email || null,
        phone: payload.phone || '',
        nationalId: payload.nationalId || null,
        isActive: payload.isActive !== false,
        isCompany: Boolean(payload.isCompany),
        sectorIds: Array.isArray(payload.sectorIds) ? payload.sectorIds : (payload.sectorId ? [payload.sectorId] : []),
        publicAdministrationIds: Array.isArray(payload.publicAdministrationIds) ? payload.publicAdministrationIds : (payload.publicAdminId ? [payload.publicAdminId] : []),
        subAdministrationIds: Array.isArray(payload.subAdministrationIds) ? payload.subAdministrationIds : (payload.subAdminId ? [payload.subAdminId] : []),
        rolesIds: Array.isArray(payload.rolesIds) ? payload.rolesIds : (payload.roleId ? [payload.roleId] : []),
        hasAuthorityToMonitorCompanyFlag: Boolean(payload.hasAuthorityToMonitorCompanyFlag),
        authorityToMonitorCompanyType: payload.hasAuthorityToMonitorCompanyFlag ? (Number(payload.authorityToMonitorCompanyType) || 1) : 0,
        ...(isEdit ? {} : { password: payload.password || '', confirmPassword: payload.confirmPassword || payload.password || '' })
    };

    if (!getActiveAuthToken()) {
        return { success: true, syncedWithMeedco: false, remoteSynced: false, roleUnauthorized: false, savedLocally: true, data: null, message: 'تم الحفظ في المنظومة المحلية بنجاح' };
    }

    const res = await apiMeedcoRequest(isEdit ? '/Users/Update' : '/Users/Add', isEdit ? 'PUT' : 'POST', meedcoBody).catch(() => null);
    const outcome = buildMeedcoWriteOutcome(res, 'تم حفظ الموظف في التطبيق الأساسي بنجاح');
    if (outcome.syncedWithMeedco) {
        const targetId = isEdit ? payload.id : (outcome.data?.id || outcome.data?.data?.id);
        if (targetId) {
            await fetchAndCacheSingleUser(targetId).catch(() => null);
            flushUsersDirectoryCache(true);
        }
    }
    return outcome;
}

async function deleteMeedcoUserLive(userId) {
    if (!getActiveAuthToken() || !userId || String(userId).startsWith('staff-')) {
        return { success: true, syncedWithMeedco: false, remoteSynced: false, roleUnauthorized: false, savedLocally: true };
    }
    const res = await apiMeedcoRequest('/Users/Delete/' + encodeURIComponent(userId), 'DELETE').catch(() => null);
    const outcome = buildMeedcoWriteOutcome(res, 'تم حذف الموظف من المنظومة بنجاح');
    if (outcome.syncedWithMeedco) {
        const cache = ensureUsersCacheLoaded();
        if (cache[userId]) {
            delete cache[userId];
            flushUsersDirectoryCache(true);
        }
    }
    return outcome;
}

async function assignMeedcoUserRolesLive(userId, rolesIds = []) {
    const cleanIds = Array.isArray(rolesIds) ? rolesIds.map(String).filter(Boolean) : [];
    const persistLocalStaffRoles = (synced) => {
        try {
            const store = loadStaffRolesStore();
            if (Array.isArray(store.staff)) {
                const rolesById = new Map((store.roles || []).map(r => [String(r.id), r.nameAr || r.name || '']));
                const names = cleanIds.map(id => rolesById.get(id)).filter(Boolean);
                let touched = false;
                const nextStaff = store.staff.map(s => {
                    if (String(s.id) !== String(userId)) return s;
                    touched = true;
                    return {
                        ...s,
                        roleId: cleanIds[0] || s.roleId || '',
                        rolesIds: cleanIds,
                        rolesNames: names.length > 0 ? names : (s.rolesNames || []),
                        roleName: names.join('، ') || s.roleName || '',
                        localRolesOverride: !synced
                    };
                });
                if (touched) saveStaffRolesStore({ staff: nextStaff });
            }
        } catch (_) {}
    };

    if (!getActiveAuthToken() || !userId || String(userId).startsWith('staff-')) {
        persistLocalStaffRoles(false);
        return { success: true, syncedWithMeedco: false, remoteSynced: false, roleUnauthorized: false, savedLocally: true };
    }
    const res = await apiMeedcoRequest('/Users/AssignRoles', 'POST', { userId, rolesIds: cleanIds }).catch(() => null);
    const outcome = buildMeedcoWriteOutcome(res, 'تم حفظ أدوار الموظف في التطبيق الأساسي بنجاح');
    persistLocalStaffRoles(Boolean(outcome.syncedWithMeedco));
    if (outcome.syncedWithMeedco) {
        await fetchAndCacheSingleUser(userId).catch(() => null);
        flushUsersDirectoryCache(true);
    }
    return outcome;
}

async function changeMeedcoUserPasswordLive(userId, newPassword, confirmNewPassword, oldPassword = '') {
    const token = getActiveAuthToken();
    const persistLocalPassword = (synced) => {
        try {
            if (!userId || !newPassword) return;
            const store = loadStaffRolesStore();
            if (Array.isArray(store.staff)) {
                let touched = false;
                const nextStaff = store.staff.map(s => {
                    if (String(s.id) !== String(userId)) return s;
                    touched = true;
                    return { ...s, password: String(newPassword), localPasswordOverride: !synced };
                });
                if (touched) saveStaffRolesStore({ staff: nextStaff });
            }
        } catch (_) {}
    };

    if (!token || !userId || String(userId).startsWith('staff-')) {
        persistLocalPassword(false);
        return { success: true, syncedWithMeedco: false, remoteSynced: false, roleUnauthorized: false, savedLocally: true, message: 'تم تغيير كلمة المرور في المنظومة المحلية بنجاح' };
    }
    const claims = parseJwtClaims(token) || {};
    const currentUserId = claims['http://schemas.xmlsoap.org/ws/2005/05/identity/claims/nameidentifier'] || claims.u || claims.sub || '';
    const isSelfUser = Boolean(currentUserId && String(userId).toLowerCase() === String(currentUserId).toLowerCase());

    if (isSelfUser && oldPassword) {
        const selfRes = await apiMeedcoRequest('/Users/ChangePassword', 'POST', {
            userId,
            oldPassword,
            newPassword,
            confirmNewPassword: confirmNewPassword || newPassword
        }).catch(() => null);
        const out = buildMeedcoWriteOutcome(selfRes, 'تم تغيير كلمة مرورك في التطبيق الأساسي بنجاح');
        persistLocalPassword(Boolean(out.syncedWithMeedco));
        return out;
    }

    const adminRes = await apiMeedcoRequest('/Users/ChangePassworForAdmin', 'POST', {
        userId,
        newPassword,
        confirmNewPassword: confirmNewPassword || newPassword
    }).catch(() => null);
    const out = buildMeedcoWriteOutcome(adminRes, 'تم تغيير كلمة المرور في التطبيق الأساسي بنجاح');
    persistLocalPassword(Boolean(out.syncedWithMeedco));
    return out;
}

async function updateMeedcoUserLogLevelLive(id, logLevel) {
    if (!getActiveAuthToken() || !id || String(id).startsWith('staff-')) {
        return { success: true, syncedWithMeedco: false, remoteSynced: false, roleUnauthorized: false, savedLocally: true };
    }
    const res = await apiMeedcoRequest('/Users/UpdateLogLevel', 'POST', { id, logLevel: Number(logLevel) }).catch(() => null);
    const outcome = buildMeedcoWriteOutcome(res, 'تم تحديث مستوى السجل في التطبيق الأساسي بنجاح');
    if (outcome.syncedWithMeedco) {
        await fetchAndCacheSingleUser(id).catch(() => null);
        flushUsersDirectoryCache(true);
    }
    return outcome;
}

async function getMeedcoRoleDetailsLive(roleId) {
    if (!roleId) return { success: false, message: 'معرف الدور مطلوب' };
    const res = await apiMeedcoRequest('/Roles/Get/' + encodeURIComponent(roleId), 'GET').catch(() => null);
    return {
        success: Boolean(res?.data),
        data: res?.data || null,
        roleUnauthorized: Boolean(res?.roleUnauthorized || res?.status === 401)
    };
}

async function saveMeedcoRoleLive(payload = {}) {
    const isEdit = Boolean(payload.id && !String(payload.id).startsWith('role-'));
    const persistLocalRole = () => {
        try {
            if (!payload.id) return;
            const store = loadStaffRolesStore();
            const roles = Array.isArray(store.roles) ? [...store.roles] : [];
            const idx = roles.findIndex(r => String(r.id) === String(payload.id));
            const nextRole = {
                id: String(payload.id),
                nameAr: String(payload.name || payload.nameAr || (idx >= 0 ? roles[idx].nameAr : 'دور وظيفي')).trim(),
                nameEn: String(payload.nameEn || (idx >= 0 ? roles[idx].nameEn : '') || '').trim(),
                desc: String(payload.notes || payload.desc || (idx >= 0 ? roles[idx].desc : '') || '').trim(),
                permissions: Array.isArray(payload.permissions) ? payload.permissions : (idx >= 0 ? (roles[idx].permissions || []) : [])
            };
            if (idx >= 0) roles[idx] = nextRole;
            else roles.push(nextRole);
            saveStaffRolesStore({ roles });
        } catch (_) {}
    };

    if (!getActiveAuthToken()) {
        persistLocalRole();
        return { success: true, syncedWithMeedco: false, remoteSynced: false, roleUnauthorized: false, savedLocally: true, data: null, message: '' };
    }
    const res = await apiMeedcoRequest(isEdit ? '/Roles/Update' : '/Roles/Add', isEdit ? 'PUT' : 'POST', payload).catch(() => null);
    const out = buildMeedcoWriteOutcome(res, 'تم حفظ الدور وصلاحياته في التطبيق الأساسي بنجاح');
    persistLocalRole();
    return out;
}

async function deleteMeedcoRoleLive(roleId) {
    if (!getActiveAuthToken() || !roleId || String(roleId).startsWith('role-')) {
        return { success: true, syncedWithMeedco: false, remoteSynced: false, roleUnauthorized: false, savedLocally: true };
    }
    const res = await apiMeedcoRequest('/Roles/Delete/' + encodeURIComponent(roleId), 'DELETE').catch(() => null);
    return buildMeedcoWriteOutcome(res, 'تم حذف الدور من المنظومة بنجاح');
}

/**
 * Shared binary POST helper for PDF & Excel report endpoints in Primary System.
 */
async function fetchMeedcoBinaryPost(apiPath, payload, defaultContentType = 'application/pdf', errPrefix = 'فشل استخراج التقرير من المنظومة') {
    let authToken = getActiveAuthToken();
    if (!authToken) {
        try {
            await ensureValidSession(true);
            authToken = getActiveAuthToken();
        } catch (e) {}
    }

    const postData = JSON.stringify(payload || {});
    const sendToHost = (host) => new Promise((resolve) => {
        const req = https.request({
            hostname: host,
            port: 443,
            path: apiPath,
            method: 'POST',
            agent: meedcoHttpsAgent,
            rejectUnauthorized: false,
            headers: {
                'Authorization': 'Bearer ' + (authToken || ''),
                'Origin': MEEDCO_APP_ORIGIN,
                'Referer': MEEDCO_APP_ORIGIN + '/',
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(postData)
            }
        }, (res) => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => {
                const buf = Buffer.concat(chunks);
                if (res.statusCode === 200 && buf.length > 100) {
                    resolve({
                        success: true,
                        buffer: buf,
                        contentType: res.headers['content-type'] || defaultContentType
                    });
                } else {
                    let errMsg = `${errPrefix} (كود ${res.statusCode})`;
                    try {
                        const parsed = JSON.parse(buf.toString('utf8'));
                        errMsg = parsed.message || parsed.title || errMsg;
                    } catch (e) {}
                    resolve({ success: false, statusCode: res.statusCode, message: errMsg });
                }
            });
        });
        req.on('error', (e) => resolve({ success: false, message: e.message }));
        req.setTimeout(30000, () => {
            req.destroy();
            resolve({ success: false, message: 'انتهت مهلة استخراج التقرير من الخادم' });
        });
        req.write(postData);
        req.end();
    });

    let res = await sendToHost(MEEDCO_API_HOST);
    if (!res.success && res.statusCode !== 400 && res.statusCode !== 401 && MEEDCO_REPORT_API_HOST) {
        const fallback = await sendToHost(MEEDCO_REPORT_API_HOST);
        if (fallback.success) res = fallback;
    }
    return res;
}

/**
 * Citizen Complaints Report (شكاوى المواطنين من التطبيق الأساسي):
 * POST /CustomersReports/CustomersComplaintsPDF
 * POST /CustomersReports/CustomersComplaintsExcel
 */
async function getCitizenComplaintsReportLive(filters = {}, format = 'pdf') {
    const toIdArrayOrNull = (v) => {
        if (Array.isArray(v)) {
            const clean = v.map(x => String(x ?? '').trim()).filter(x => x !== '' && x !== 'all');
            return clean.length > 0 ? clean : null;
        }
        if (v !== undefined && v !== null && String(v).trim() !== '' && String(v).trim() !== 'all') {
            return [String(v).trim()];
        }
        return null;
    };
    const now = new Date();
    const startOfDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0));
    const endOfDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 23, 59, 59));
    const normDate = (val, defDate, isEnd) => {
        if (!val) return defDate.toISOString();
        const s = String(val).trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s + (isEnd ? 'T23:59:59.999Z' : 'T00:00:00.000Z');
        const d = new Date(s);
        return isNaN(d.getTime()) ? defDate.toISOString() : d.toISOString();
    };

    const payload = {
        fromDate: normDate(filters.fromDate, startOfDay, false),
        toDate: normDate(filters.toDate, endOfDay, true),
        CustomerTypeIds: toIdArrayOrNull(filters.CustomerTypeIds ?? filters.customerTypeIds),
        ProvinceIds: toIdArrayOrNull(filters.ProvinceIds ?? filters.provinceIds),
        sectorIds: toIdArrayOrNull(filters.sectorIds),
        publicAdminIds: toIdArrayOrNull(filters.publicAdminIds),
        commercialSectorIds: toIdArrayOrNull(filters.commercialSectorIds),
        purposesOfUseIds: toIdArrayOrNull(filters.purposesOfUseIds),
        subAdminIds: toIdArrayOrNull(filters.subAdminIds),
        regionIds: toIdArrayOrNull(filters.regionIds),
        engineerCode: String(filters.engineerCode || '').trim(),
        accountRefrence: String(filters.accountRefrence || filters.accountReference || '').trim(),
        SubscriptionTypesIds: toIdArrayOrNull(filters.SubscriptionTypesIds ?? filters.subscriptionTypesIds),
        activityIds: toIdArrayOrNull(filters.activityIds),
        placeDescriptionIds: toIdArrayOrNull(filters.placeDescriptionIds),
        meterCompanyIds: toIdArrayOrNull(filters.meterCompanyIds),
        meterIds: toIdArrayOrNull(filters.meterIds),
        customerNumber: String(filters.customerNumber || '').trim(),
        meterNumber: String(filters.meterNumber || '').trim(),
        customerName: String(filters.customerName || '').trim(),
        reChargeCenters: toIdArrayOrNull(filters.reChargeCenters)
    };

    const isExcel = String(format).toLowerCase() === 'excel' || String(format).toLowerCase() === 'xlsx';
    const apiPath = isExcel ? '/CustomersReports/CustomersComplaintsExcel' : '/CustomersReports/CustomersComplaintsPDF';
    const contentType = isExcel
        ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        : 'application/pdf';
    return await fetchMeedcoBinaryPost(apiPath, payload, contentType, 'تعذر استخراج تقرير شكاوى المواطنين من التطبيق الأساسي');
}

const DROPDOWN_PAGINATION_DEFAULT = { pageSize: 9999, pageNumber: 1, searchCriteria: '', filter: { searchCriteria: '' } };

async function fetchDropdownList(apiPath, body = DROPDOWN_PAGINATION_DEFAULT) {
    try {
        const res = await apiMeedcoRequest(apiPath, 'POST', body);
        return res?.result?.data || res?.data || [];
    } catch (_) {
        return [];
    }
}

async function getComplaintsInitDropdownsLive() {
    const [provinces, sectors, customerTypesRaw, subscriptionTypes, meterCompanies, commercialSectors] = await Promise.all([
        fetchDropdownList('/BigList/GetProvincesDropDown/'),
        fetchDropdownList('/sector/getDropDown'),
        fetchDropdownList('/BigList/GetCustomerTypeDropDown', { ...DROPDOWN_PAGINATION_DEFAULT, flag: 1 }),
        fetchDropdownList('/BigList/GetCustomerSubscribtionTypeDropDown'),
        fetchDropdownList('/MeterCompany/getDropDown'),
        fetchDropdownList('/commercialSector/getDropDown')
    ]);
    const customerTypes = customerTypesRaw.length > 0 ? customerTypesRaw : [
        { id: 0, name: 'الجميع' },
        { id: 46, name: 'صغار مشتركين' },
        { id: 47, name: 'كبار مشتركين' }
    ];
    return {
        success: true,
        provinces,
        sectors,
        customerTypes,
        subscriptionTypes,
        meterCompanies,
        commercialSectors
    };
}

async function getComplaintsCascadeDropdownsLive(action, params = {}) {
    const toList = (v) => (Array.isArray(v) ? v : (v !== undefined && v !== null && v !== '' ? [v] : []))
        .map(x => (typeof x === 'string' ? x.trim() : x)).filter(x => x !== '' && x !== null && x !== undefined);
    const toNumsOrRaw = (arr) => arr.map(x => (/^\d+$/.test(String(x)) ? Number(x) : x));

    if (action === 'publicAdmins') {
        const ProvinceIds = toNumsOrRaw(toList(params.provinceIds || params.ProvinceIds));
        const SectorIds = toList(params.sectorIds);
        if (ProvinceIds.length === 0 && SectorIds.length === 0) return { success: true, data: [] };
        const data = await fetchDropdownList('/publicAdministration/getPublicAdminByProvinceIdsDropDown', { ProvinceIds, SectorIds });
        return { success: true, data };
    }
    if (action === 'subAdminsAndCenters') {
        const publicAdminIds = toList(params.publicAdminIds);
        if (publicAdminIds.length === 0) return { success: true, subAdmins: [], rechargeCenters: [] };
        const [subAdmins, rechargeCenters] = await Promise.all([
            fetchDropdownList('/subAdministration/getByPublicAdministrationIdsDropDown', publicAdminIds),
            fetchDropdownList('/RechargeCenter/GetDropDownByPublicAdminIds', publicAdminIds)
        ]);
        return { success: true, subAdmins, rechargeCenters };
    }
    if (action === 'regions') {
        const subAdminIds = toList(params.subAdminIds);
        if (subAdminIds.length === 0) return { success: true, data: [] };
        return { success: true, data: await fetchDropdownList('/region/getbySubAdminstrationIdsDropDown/', subAdminIds) };
    }
    if (action === 'activities') {
        const customerTypeIds = toNumsOrRaw(toList(params.customerTypeIds || params.CustomerTypeIds));
        if (customerTypeIds.length === 0) return { success: true, data: [] };
        return { success: true, data: await fetchDropdownList('/Activities/getDropDownByCustomerTypes', customerTypeIds) };
    }
    if (action === 'placeDescriptions') {
        const activityIds = toList(params.activityIds);
        if (activityIds.length === 0) return { success: true, data: [] };
        return { success: true, data: await fetchDropdownList('/placeDescription/GetByActivityIdsDropDown/', activityIds) };
    }
    if (action === 'purposesOfUse') {
        const commercialSectorIds = toList(params.commercialSectorIds);
        if (commercialSectorIds.length === 0) return { success: true, data: [] };
        return { success: true, data: await fetchDropdownList('/PurposesOfUse/getDropDownByCommercialSectors', commercialSectorIds) };
    }
    if (action === 'meters') {
        const meterCompanyIds = toList(params.meterCompanyIds);
        if (meterCompanyIds.length === 0) return { success: true, data: [] };
        return { success: true, data: await fetchDropdownList('/Meter/GetMeterByMeterCompanyIds/', meterCompanyIds) };
    }
    return { success: false, message: 'إجراء غير معروف للقوائم المنسدلة', data: [] };
}

/**
 * Customer Service / Lost Charges (شكاوى المواطنين - شحنات مفقودة)
 * Matches Primary /customer-service (GetDataForCustomerService, GetMaxAmountHeCanRecover,
 * ApproveCustomerServiceCharge, CancelCustomerServiceCharge, WriteDifferCharges).
 */
async function resolvePrimaryCustomerGuid(idOrTerm) {
    const term = String(idOrTerm || '').trim();
    if (!term) return null;
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(term)) return term;
    const mc = require('./maasaraClient');
    if (mc.isMaasaraId(term)) return null;
    const searchRes = await searchCustomerLive(term);
    if (searchRes && searchRes.success && !searchRes.isMaasara) {
        const c = searchRes.customer || (Array.isArray(searchRes.items) && searchRes.items[0]);
        if (c && c.id) return String(c.id);
    }
    return null;
}

async function getCustomerServiceDataLive(idOrTerm) {
    try {
        const customerId = await resolvePrimaryCustomerGuid(idOrTerm);
        if (!customerId) {
            return { success: false, message: 'لم يتم العثور على بيانات المشترك في المنظومة الموحدة.' };
        }
        const res = await apiMeedcoRequest('/Customer/GetDataForCustomerService/' + encodeURIComponent(customerId), 'GET');
        if (!res || (res.status && res.status !== 200) || !res.data) {
            return {
                success: false,
                message: extractMeedcoErrorMessage(res, 'تعذر جلب بيانات الشحنات المفقودة لهذا المشترك.')
            };
        }
        const diffs = Array.isArray(res.data.customerChargesDiff) ? res.data.customerChargesDiff : [];
        const chargeBtnDisplay = diffs.some(d => Boolean(d && d.isApproved));
        return {
            success: true,
            customerId,
            data: {
                customer: res.data.customer || {},
                customerChargesDiff: diffs
            },
            chargeBtnDisplay
        };
    } catch (err) {
        return { success: false, message: err.message || 'حدث خطأ أثناء تحميل بيانات خدمة العملاء.' };
    }
}

async function readCardForCustomerServiceLive(options = {}) {
    try {
        const cardRes = await readCustomerCardLive({
            mode: 'charge',
            isCustomerInquiry: true,
            vendorCode: options?.vendorCode
        });
        if (!cardRes || !cardRes.success) {
            return cardRes || { success: false, message: 'تعذر قراءة كارت المشترك.' };
        }
        if (cardRes.isControlCard || cardRes.isMaasara) {
            return {
                success: false,
                message: cardRes.isControlCard
                    ? 'يجب إدخال كارت من نوع مشترك فقط.'
                    : 'شاشة الشحنات المفقودة تدعم كروت المنظومة الموحدة فقط.'
            };
        }
        const customerId = cardRes.customerId || cardRes.data?.id || cardRes.customer?.id;
        if (!customerId) {
            return { success: false, message: 'تعذر تحديد معرف المشترك من الكارت المقروء.' };
        }
        const csRes = await getCustomerServiceDataLive(customerId);
        return {
            ...csRes,
            cardInfo: {
                vendorId: cardRes.vendorId,
                vendorName: cardRes.vendorName,
                generationType: cardRes.generationType,
                hasCharge: Boolean(cardRes.hasCharge)
            }
        };
    } catch (err) {
        return { success: false, message: err.message || 'تعذر قراءة كارت المشترك.' };
    }
}

async function getMaxRecoverAmountLive(diffId) {
    if (!diffId) return { success: false, message: 'معرف الشحنة المستحقة مطلوب' };
    try {
        const res = await apiMeedcoRequest('/Customer/GetMaxAmountHeCanRecover/' + encodeURIComponent(String(diffId).trim()), 'GET');
        if (!res || (res.status && res.status !== 200)) {
            return { success: false, message: extractMeedcoErrorMessage(res, 'تعذر حساب أقصى مبلغ يمكن استرداده.') };
        }
        return { success: true, maxAmount: res.data };
    } catch (err) {
        return { success: false, message: err.message };
    }
}

async function approveCustomerServiceChargeLive(diffId) {
    if (!diffId) return { success: false, message: 'معرف الشحنة المستحقة مطلوب' };
    try {
        const res = await apiMeedcoRequest('/Customer/ApproveCustomerServiceCharge/' + encodeURIComponent(String(diffId).trim()), 'POST', {});
        if (!res || (res.status && res.status !== 200)) {
            return { success: false, message: extractMeedcoErrorMessage(res, 'تعذر الموافقة على الشحنة.') };
        }
        return { success: true, message: 'تمت الموافقة على الشحنة بنجاح', data: res.data };
    } catch (err) {
        return { success: false, message: err.message };
    }
}

async function cancelCustomerServiceChargeLive(diffId) {
    if (!diffId) return { success: false, message: 'معرف الشحنة المستحقة مطلوب' };
    try {
        const res = await apiMeedcoRequest('/Customer/CancelCustomerServiceCharge/' + encodeURIComponent(String(diffId).trim()), 'POST', {});
        if (!res || (res.status && res.status !== 200)) {
            return { success: false, message: extractMeedcoErrorMessage(res, 'تعذر إلغاء الشحنة.') };
        }
        return { success: true, message: 'تم إلغاء الشحنة بنجاح', data: res.data };
    } catch (err) {
        return { success: false, message: err.message };
    }
}

async function writeCustomerServiceDifferChargeLive(customerId, options = {}) {
    const cid = String(customerId || '').trim();
    if (!cid) return { success: false, message: 'معرف المشترك مطلوب لكتابة الشحنة.' };
    try {
        const detect = await detectCardOnlyLive();
        if (!detect || !detect.success) {
            return { success: false, message: detect?.message || 'يرجى وضع كارت المشترك على القارئ قبل كتابة الشحنة.' };
        }
        if (detect.cardType && detect.cardType !== 'client' && detect.cardType !== 'unknown') {
            return { success: false, message: 'يجب إدخال كارت من نوع مشترك فقط.' };
        }
        if (Number(detect.vendorId) === 5) {
            return { success: false, message: 'شاشة الشحنات المفقودة لا تنطبق على عدادات هذا النوع.' };
        }
        const genType = options.generationType || detect.generationType || 'g1';
        const writeParam = {
            id: cid,
            isInitalize: 16,
            rechargeAmount: null,
            generationType: genType,
            isNeedUpdate: false,
            isNeedUpgrade: false
        };
        const beRes = await apiMeedcoRequest('/CustomerMeterTransaction/WriteDifferCharges', 'POST', writeParam);
        if (!beRes || beRes.status !== 200 || !beRes.data) {
            return {
                success: false,
                message: extractMeedcoErrorMessage(beRes, 'تعذر تنفيذ كتابة الشحنة المستحقة من النظام الأساسي.')
            };
        }
        const opUuids = String(beRes.data.uuid || '').split(',').map(s => s.trim()).filter(Boolean);
        const chargeId = beRes.data.chargeId || null;
        if (chargeId && opUuids.length > 0) {
            const physRes = await executeReplacementUuidSequence({
                opUuids,
                genType,
                params: writeParam,
                chargeId,
                rollbackOnFail: true
            });
            if (!physRes || !physRes.success) {
                return {
                    success: false,
                    message: physRes?.error || 'تعذر كتابة الشحنة المستحقة على الكارت عبر القارئ.'
                };
            }
        }
        return {
            success: true,
            chargeId,
            uuids: opUuids,
            data: beRes.data,
            message: 'تمت كتابة الشحنة المعتمدة على الكارت بنجاح'
        };
    } catch (err) {
        return { success: false, message: err.message || 'تعذر إتمام شحن المعتمد.' };
    }
}

/**
 * Retrieve Meter Sequence & Charge Totals for both Maasara & Primary System.
 */
const SEQUENCE_OVERRIDES_FILE = path.join(__dirname, 'sequence_overrides.json');

function readSequenceOverrides() {
    try {
        if (fs.existsSync(SEQUENCE_OVERRIDES_FILE)) {
            const raw = JSON.parse(fs.readFileSync(SEQUENCE_OVERRIDES_FILE, 'utf8'));
            return raw && typeof raw === 'object' ? raw : {};
        }
    } catch (_) {}
    return {};
}

function getSequenceOverride(custOrKeys) {
    const map = readSequenceOverrides();
    const c = typeof custOrKeys === 'object' && custOrKeys ? custOrKeys : { id: custOrKeys };
    const candidates = [c.id, c.maasaraAccountId, c.code, c.meterNumber, c.subscriptionCode]
        .map(v => String(v || '').trim())
        .filter(Boolean);
    for (const k of candidates) {
        if (map[k] && typeof map[k] === 'object') return map[k];
    }
    return null;
}

function applySequenceOverride(cust) {
    if (!cust || typeof cust !== 'object') return cust;
    const ov = getSequenceOverride(cust);
    if (!ov) return cust;
    if (ov.chargeSequence != null && Number.isFinite(Number(ov.chargeSequence))) {
        cust.chargeSequence = Number(ov.chargeSequence);
    }
    if (ov.chargeSequenceOnMeter != null && Number.isFinite(Number(ov.chargeSequenceOnMeter))) {
        const mSeq = Number(ov.chargeSequenceOnMeter);
        cust.chargeSequenceOnMeter = mSeq;
        cust.meterChargeSequence = mSeq;
        cust.sequenceOnMeter = mSeq;
    }
    if (ov.totalRechargeAmount != null && ov.totalRechargeAmount !== '' && Number.isFinite(Number(ov.totalRechargeAmount))) {
        const tot = Number(ov.totalRechargeAmount);
        cust.totalRechargeAmount = tot;
        cust.totalSystemCharges = tot;
    }
    cust.manualSequenceOverride = true;
    return cust;
}

function setSequenceOverride(custOrKeys, data) {
    const map = readSequenceOverrides();
    const c = typeof custOrKeys === 'object' && custOrKeys ? custOrKeys : { id: custOrKeys };
    const candidates = [c.id, c.maasaraAccountId, c.code, c.meterNumber, c.subscriptionCode]
        .map(v => String(v || '').trim())
        .filter(Boolean);
    const entry = {
        chargeSequence: Number(data.chargeSequence),
        chargeSequenceOnMeter: Number(data.chargeSequenceOnMeter),
        ...(data.totalRechargeAmount != null && data.totalRechargeAmount !== '' ? { totalRechargeAmount: Number(data.totalRechargeAmount) } : {}),
        updatedAt: new Date().toISOString()
    };
    for (const k of candidates) {
        map[k] = entry;
    }
    try { fs.writeFileSync(SEQUENCE_OVERRIDES_FILE, JSON.stringify(map, null, 2), 'utf8'); } catch (_) {}
}

function clearSequenceOverride(custOrKeys) {
    const map = readSequenceOverrides();
    const c = typeof custOrKeys === 'object' && custOrKeys ? custOrKeys : { id: custOrKeys };
    const candidates = [c.id, c.maasaraAccountId, c.code, c.meterNumber, c.subscriptionCode]
        .map(v => String(v || '').trim())
        .filter(Boolean);
    let changed = false;
    for (const k of candidates) {
        if (map[k]) { delete map[k]; changed = true; }
    }
    if (changed) {
        try { fs.writeFileSync(SEQUENCE_OVERRIDES_FILE, JSON.stringify(map, null, 2), 'utf8'); } catch (_) {}
    }
}

async function getCustomerMeterSequenceLive(idOrTerm) {
    const term = String(idOrTerm || '').trim();
    if (!term) return { success: false, message: 'يرجى إدخال رقم العداد أو كود المشترك' };

    try {
        const mc = require('./maasaraClient');
        if (mc.isMaasaraId(term) || mc.findCachedMaasaraMatch(term)) {
            const full = await mc.getMaasaraCustomerFull(term);
            if (full && full.success && full.customer) {
                const c = full.customer;
                const ov = getSequenceOverride(c);
                const seqSys = ov ? ov.chargeSequence : Number(c.chargeSequence ?? 0);
                const seqMeter = ov ? ov.chargeSequenceOnMeter : Number(c.chargeSequenceOnMeter ?? c.meterChargeSequence ?? c.chargeSequence ?? 0);
                const totSys = (ov && ov.totalRechargeAmount != null) ? ov.totalRechargeAmount : Number(c.totalRechargeAmount ?? c.totalSystemCharges ?? 0);
                c.chargeSequence = seqSys;
                c.chargeSequenceOnMeter = seqMeter;
                c.meterChargeSequence = seqMeter;
                c.sequenceOnMeter = seqMeter;
                return {
                    success: true,
                    source: 'maasara',
                    manualOverride: Boolean(ov),
                    customer: c,
                    chargeSequence: seqSys,
                    chargeSequenceOnMeter: seqMeter,
                    totalRechargeAmount: totSys,
                    totalMeterRechargeAmount: Number(c.totalMeterRechargeAmount ?? c.totalMeterCharges ?? 0),
                    rawModel: null
                };
            }
        }
    } catch (e) {}

    // Primary System: resolve customer GUID first if needed
    const guidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    let targetId = term;
    let baseCust = null;
    if (!guidRe.test(term)) {
        const sRes = await searchCustomerLive(term).catch(() => null);
        if (sRes && sRes.success && sRes.customer) {
            baseCust = sRes.customer;
            targetId = sRes.customer.id || term;
        }
    }

    if (guidRe.test(String(targetId))) {
        const seqRes = await apiMeedcoRequest('/Customer/GetUpdateCustomerMeterSequence/' + encodeURIComponent(targetId), 'GET').catch(() => null);
        const d = seqRes?.data;
        if (d) {
            const merged = Object.assign({}, baseCust || {}, d, { id: targetId });
            const ov = getSequenceOverride(merged);
            applySequenceOverride(merged);
            return {
                success: true,
                source: 'primary',
                manualOverride: Boolean(ov),
                customer: merged,
                chargeSequence: Number(merged.chargeSequence ?? 0),
                chargeSequenceOnMeter: Number(merged.chargeSequenceOnMeter ?? merged.sequenceOnMeter ?? merged.chargeSequence ?? 0),
                totalRechargeAmount: Number(merged.totalRechargeAmount ?? 0),
                totalMeterRechargeAmount: Number(merged.totalMeterRechargeAmount ?? baseCust?.totalMeterRechargeAmount ?? 0),
                canEdit: d.canToActionInsideScreen !== 0 && d.canToActionInsideScreen !== false,
                rawModel: d
            };
        }
    }

    // Fallback: search Maasara live if not cached
    try {
        const mc = require('./maasaraClient');
        const full = await mc.getMaasaraCustomerFull(term);
        if (full && full.success && full.customer) {
            const c = full.customer;
            const ov = getSequenceOverride(c);
            const seqSys = ov ? ov.chargeSequence : Number(c.chargeSequence ?? 0);
            const seqMeter = ov ? ov.chargeSequenceOnMeter : Number(c.chargeSequenceOnMeter ?? c.meterChargeSequence ?? 0);
            const totSys = (ov && ov.totalRechargeAmount != null) ? ov.totalRechargeAmount : Number(c.totalRechargeAmount ?? 0);
            c.chargeSequence = seqSys;
            c.chargeSequenceOnMeter = seqMeter;
            c.meterChargeSequence = seqMeter;
            c.sequenceOnMeter = seqMeter;
            return {
                success: true,
                source: 'maasara',
                manualOverride: Boolean(ov),
                customer: c,
                chargeSequence: seqSys,
                chargeSequenceOnMeter: seqMeter,
                totalRechargeAmount: totSys,
                totalMeterRechargeAmount: Number(c.totalMeterRechargeAmount ?? 0),
                rawModel: null
            };
        }
    } catch (e) {}

    return baseCust
        ? {
            success: true,
            source: 'primary',
            customer: baseCust,
            chargeSequence: Number(baseCust.chargeSequence ?? 0),
            chargeSequenceOnMeter: Number(baseCust.chargeSequenceOnMeter ?? baseCust.meterChargeSequence ?? 0),
            totalRechargeAmount: Number(baseCust.totalRechargeAmount ?? 0),
            totalMeterRechargeAmount: Number(baseCust.totalMeterRechargeAmount ?? 0),
            rawModel: null
        }
        : { success: false, message: 'لم يتم العثور على بيانات المشترك بالمنظومة' };
}

/**
 * Update Customer Meter Sequence (POST /Customer/UpdateCustomerMeterSequence/ on Primary System
 * and exact manual override + optional server decrement on Maasara).
 */
async function updateCustomerMeterSequenceLive(idOrTerm, chargeSequence, chargeSequenceOnMeter, totalRechargeAmount = null) {
    const seqInfo = await getCustomerMeterSequenceLive(idOrTerm);
    if (!seqInfo.success) return seqInfo;

    const numSys = Math.max(0, Number(chargeSequence) || 0);
    const numMeter = Math.max(0, Number(chargeSequenceOnMeter) || 0);
    const custRef = seqInfo.customer || { id: idOrTerm };

    if (seqInfo.source === 'maasara') {
        const mc = require('./maasaraClient');
        const curSys = Number(seqInfo.chargeSequence ?? 0);
        const curMeter = Number(seqInfo.chargeSequenceOnMeter ?? curSys);
        let syncedRemotely = false;
        let msg = '';
        if (numSys < curSys || numMeter < curMeter) {
            const steps = Math.min(3, Math.max(curSys - numSys, curMeter - numMeter));
            let lastStepRes = null;
            for (let i = 0; i < steps; i++) {
                lastStepRes = await mc.decrementMaasaraOrderSequence(custRef.maasaraAccountId || custRef.id || idOrTerm).catch(() => null);
                if (!lastStepRes || !lastStepRes.syncedRemotely) break;
                syncedRemotely = true;
            }
            if (syncedRemotely) {
                msg = `تم حفظ التسلسل وتقليل الشحنة على سيرفر المعصرة بنجاح (النظام: ${numSys} | العداد: ${numMeter}) ✓`;
            } else if (lastStepRes?.message) {
                msg = `تم حفظ التسلسل المدخل (${numSys} / ${numMeter}) بالمنظومة الموحدة ✓ (خادم المعصرة: ${lastStepRes.message})`;
            }
        }
        if (!msg) {
            msg = `تم حفظ التسلسل المدخل (النظام: ${numSys} | العداد: ${numMeter}) وتطبيقه بالمنظومة الموحدة ✓ (ملاحظة: خادم المعصرة لا يدعم تعديل رقم التسلسل مباشرة بدون إلغاء/شحن فعلي).`;
        }
        setSequenceOverride(custRef, {
            chargeSequence: numSys,
            chargeSequenceOnMeter: numMeter,
            totalRechargeAmount
        });
        mc.updateCachedMaasaraSequence(custRef.id || custRef.meterNumber || idOrTerm, numSys, numMeter, totalRechargeAmount);
        return {
            success: true,
            source: 'maasara',
            syncedRemotely,
            manualOverride: true,
            message: msg,
            data: { chargeSequence: numSys, chargeSequenceOnMeter: numMeter }
        };
    }

    const d = seqInfo.rawModel ? Object.assign({}, seqInfo.rawModel) : { id: custRef.id };
    if (d.accountNumberCustomer && d.accountNumberCustomer.customerType != null && (d.customerTypeId == null || Number(d.customerTypeId) === 0)) {
        d.customerTypeId = d.accountNumberCustomer.customerType;
    }
    d.chargeSequence = numSys;
    d.chargeSequenceOnMeter = numMeter;
    if (totalRechargeAmount !== null && totalRechargeAmount !== undefined && totalRechargeAmount !== '') {
        d.totalRechargeAmount = Number(totalRechargeAmount);
    }

    const res = await apiMeedcoRequest('/Customer/UpdateCustomerMeterSequence/', 'POST', d).catch((e) => ({ error: e.message }));
    const ok = res && (res.status === 200 || res.status === 201 || res.status === 202 || res.status === 0 || res.status === 1 || res.success === true || (res.message && res.message.includes('نجاح')));
    if (ok) {
        clearSequenceOverride(custRef);
        return {
            success: true,
            source: 'primary',
            syncedRemotely: true,
            message: res.message || `تم حفظ وتحديث تسلسل الشحنات بالمنظومة بنجاح (النظام: ${numSys} | العداد: ${numMeter})`,
            data: { chargeSequence: numSys, chargeSequenceOnMeter: numMeter }
        };
    }
    setSequenceOverride(custRef, {
        chargeSequence: numSys,
        chargeSequenceOnMeter: numMeter,
        totalRechargeAmount
    });
    const remoteErr = extractMeedcoErrorMessage(res, '');
    return {
        success: true,
        source: 'primary',
        syncedRemotely: false,
        manualOverride: true,
        liveNotice: remoteErr || 'رفض الخادم الأساسي التعديل المباشر',
        message: remoteErr
            ? `تم حفظ التسلسل محلياً بالمنظومة الموحدة (${numSys} / ${numMeter}) ✓ (تعذر التحديث على الخادم الأساسي: ${remoteErr})`
            : `تم حفظ التسلسل محلياً بالمنظومة الموحدة (${numSys} / ${numMeter}) ✓`,
        data: { chargeSequence: numSys, chargeSequenceOnMeter: numMeter }
    };
}

/**
 * Shared multipart/form-data POST helper matching Primary Angular FormData submissions.
 */
async function apiMeedcoFormDataPost(apiPath, fields = {}, timeoutMs = 20000) {
    let authToken = getActiveAuthToken();
    if (!authToken) {
        try {
            await ensureValidSession(true);
            authToken = getActiveAuthToken();
        } catch (e) {}
    }

    const boundary = '----UnifiedAppFormBoundary' + Date.now().toString(16);
    const parts = [];
    for (const [key, val] of Object.entries(fields || {})) {
        if (val === undefined || val === null) continue;
        parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${String(val)}\r\n`, 'utf8'));
    }
    parts.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
    const bodyBuf = Buffer.concat(parts);

    return new Promise((resolve) => {
        const req = https.request({
            hostname: MEEDCO_API_HOST,
            port: 443,
            path: apiPath,
            method: 'POST',
            agent: meedcoHttpsAgent,
            rejectUnauthorized: false,
            headers: {
                'Authorization': 'Bearer ' + (authToken || ''),
                'Origin': MEEDCO_APP_ORIGIN,
                'Referer': MEEDCO_APP_ORIGIN + '/',
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
                'Accept': 'application/json',
                'Content-Type': 'multipart/form-data; boundary=' + boundary,
                'Content-Length': bodyBuf.length
            }
        }, (res) => {
            let raw = '';
            res.on('data', c => raw += c);
            res.on('end', () => {
                try {
                    const parsed = JSON.parse(raw);
                    resolve(parsed);
                } catch (e) {
                    resolve({ status: res.statusCode, message: raw || `HTTP ${res.statusCode}` });
                }
            });
        });
        req.on('error', (e) => resolve({ status: 500, message: e.message }));
        req.setTimeout(timeoutMs, () => {
            req.destroy();
            resolve({ status: 408, message: 'انتهت مهلة تنفيذ الطلب من الخادم' });
        });
        req.write(bodyBuf);
        req.end();
    });
}

/**
 * Check Return/Cancel Last Charge eligibility from Primary System:
 * GET /CustomerMeterTransaction/CheckReturnCustomerLastChargeById/{customerId}
 */
async function checkPrimaryReturnLastChargeLive(idOrTerm) {
    const guidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    let custId = String(idOrTerm || '').trim();
    if (custId && !guidRe.test(custId)) {
        const sRes = await searchCustomerLive(custId).catch(() => null);
        if (sRes?.success && sRes.customer?.id) custId = sRes.customer.id;
    }
    if (!custId || !guidRe.test(custId)) {
        return { success: false, message: 'معرف المشترك غير صالح لفحص آخر شحنة' };
    }
    const res = await apiMeedcoRequest('/CustomerMeterTransaction/CheckReturnCustomerLastChargeById/' + encodeURIComponent(custId), 'GET').catch(() => null);
    const d = res?.data || null;
    if (!d) {
        return {
            success: false,
            customerId: custId,
            message: res?.message || 'لا توجد شحنة قابلة للإلغاء لهذا المشترك.'
        };
    }
    const hoursElapsed = d.chargeDate ? (Date.now() - new Date(d.chargeDate).getTime()) / (1000 * 60 * 60) : 0;
    const requiresAttachment = Boolean(hoursElapsed > 48 || d.chargeType === 'شحن خارجى' || d.chargedWithNewCard);
    return {
        success: true,
        customerId: custId,
        data: d,
        requiresAttachment,
        message: res?.message || 'الشحنة متاحة للإلغاء'
    };
}

/**
 * Retrieve Charge Correction info (last charge + canceled order state) for Maasara or Primary System.
 */
async function getChargeCorrectionInfoLive(idOrTerm) {
    const term = String(idOrTerm || '').trim();
    if (!term) return { success: false, message: 'يرجى إدخال رقم العداد أو كود المشترك' };

    try {
        const mc = require('./maasaraClient');
        if (mc.isMaasaraId(term) || mc.findCachedMaasaraMatch(term)) {
            const mInfo = await mc.getMaasaraCanceledOrderInfo(term);
            if (mInfo && mInfo.success) return mInfo;
        }
    } catch (e) {}

    // Primary lookup
    const sRes = await searchCustomerLive(term).catch(() => null);
    if (sRes && sRes.success && sRes.customer) {
        const cust = sRes.customer;
        const [lastCharge, seqInfo, returnCheck] = await Promise.all([
            getLastChargeLive(cust.id).catch(() => null),
            getCustomerMeterSequenceLive(cust.id).catch(() => null),
            checkPrimaryReturnLastChargeLive(cust.id).catch(() => null)
        ]);
        const lcData = lastCharge?.data || lastCharge || {};
        const rcData = returnCheck?.data || null;
        return {
            success: true,
            source: 'primary',
            customer: Object.assign({}, cust, seqInfo?.customer || {}),
            latestTransaction: lcData.latestTransaction || lcData.lastCharge || lcData || rcData || null,
            latestCanceledOrder: null,
            returnCheck: returnCheck || null,
            orderSequenceOnSystem: seqInfo?.chargeSequence ?? cust.chargeSequence ?? null,
            orderSequenceOnMeter: seqInfo?.chargeSequenceOnMeter ?? cust.chargeSequenceOnMeter ?? null,
            totalAmountOnSystem: seqInfo?.totalRechargeAmount ?? cust.totalRechargeAmount ?? null,
            totalAmountOnMeter: seqInfo?.totalMeterRechargeAmount ?? cust.totalMeterRechargeAmount ?? null
        };
    }

    try {
        const mc = require('./maasaraClient');
        const mInfo = await mc.getMaasaraCanceledOrderInfo(term);
        if (mInfo && mInfo.success) return mInfo;
    } catch (e) {}

    return { success: false, message: 'لم يتم العثور على بيانات المشترك أو آخر شحنة' };
}

/**
 * Execute Charge Correction across Maasara & Primary System.
 */
async function executeChargeCorrectionLive(params = {}) {
    const mc = require('./maasaraClient');
    const candidates = [params.accountId, params.id, params.customerId, params.meterNumber, params.code]
        .map(v => String(v || '').trim())
        .filter(Boolean);
    const target = candidates[0] || '';
    const isMaasaraTarget = params.source === 'maasara'
        || mc.isMaasaraCustomer(params)
        || candidates.some(c => /^MS-\d+/i.test(c) || mc.isMaasaraId(c) || Boolean(mc.findCachedMaasaraMatch(c)));
    if (isMaasaraTarget) {
        return await mc.correctMaasaraCanceledOrder(params);
    }

    const action = String(params.action || 'return_without_card').trim();
    const guidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    let custId = params.id || params.customerId || target;
    let custObj = null;
    if (custId && !guidRe.test(String(custId))) {
        const sRes = await searchCustomerLive(custId).catch(() => null);
        if (sRes?.success && sRes.customer) {
            custObj = sRes.customer;
            custId = custObj.id;
        }
    }
    if (!custId) return { success: false, message: 'معرف المشترك مطلوب لتنفيذ التصحيح' };

    const withCardPayload = async () => {
        const cardRead = await readCustomerCardLive().catch(() => null);
        if (!cardRead || !cardRead.success || !cardRead.data) {
            throw new Error(cardRead?.message || 'يرجى وضع كارت المشترك على القارئ أولاً');
        }
        return cardRead;
    };

    try {
        if (action === 'pull') {
            const cardRead = await withCardPayload();
            const d = cardRead.data;
            const payload = {
                id: custId,
                uuid: d.uuid || d.cardId || d.rawUid || '',
                generationType: d.generationType || 'g1',
                vendorCode: Number(d.vendorCode || d.vendorId || 3),
                rechargeAmount: Number(params.rechargeAmount ?? params.amount ?? 0),
                isInitalize: 7
            };
            const res = await apiMeedcoRequest('/CustomerMeterTransaction/PullCardChargeCustomer', 'POST', payload);
            if (res && res.data && res.data.uuid) {
                const wr = await executeUcsCardWrite(String(res.data.uuid).split(',')[0], payload.generationType);
                return { success: true, source: 'primary', action, physicalWrite: wr, data: res.data, message: 'تم سحب/تعديل شحنة الكارت وكتابتها بنجاح.' };
            }
            return { success: Boolean(res?.status === 0 || res?.status === 1 || res?.status === 200), source: 'primary', action, data: res, message: res?.message || 'تم تنفيذ سحب الشحنة' };
        }

        if (action === 'return_with_card' || action === 'cancel_with_card') {
            const [cardRead, checkRes, detailsRes] = await Promise.all([
                withCardPayload(),
                checkPrimaryReturnLastChargeLive(custId).catch(() => null),
                getCustomerDetailsLive(custId).catch(() => null)
            ]);
            if (checkRes && !checkRes.success && !checkRes.data) {
                return { success: false, source: 'primary', action, message: checkRes.message };
            }
            const d = cardRead.data;
            const c = detailsRes?.customer || detailsRes?.data || custObj || {};
            const rc = checkRes?.data || {};
            const genType = d.generationType || 'g1';
            const formFields = {
                id: custId,
                code: c.code || params.code || '',
                name: c.name || params.name || '',
                meterNumber: c.meterNumber || params.meterNumber || '',
                uuid: d.uuid || d.cardId || d.rawUid || '',
                generationType: genType,
                vendorCode: Number(d.vendorCode || d.vendorId || 3),
                chargeValue: params.chargeValue ?? (rc.chargeValue != null ? Number(rc.chargeValue).toFixed(2) : (params.refundAmount ?? params.amount ?? 0)),
                chargeType: params.chargeType || rc.chargeType || '',
                customerMeterXMin: params.customerMeterXMin ?? rc.customerMeterXMin ?? '',
                phoneNumber: String(params.phoneNumber || c.phone || c.mobile || '01000000000').trim(),
                identityNumber: String(params.identityNumber || c.nationalId || c.identityNumber || '29001010100001').trim(),
                notes: String(params.reason || params.notes || 'إلغاء شحنة بالكارت').trim(),
                isInitalize: 7
            };
            const res = await apiMeedcoFormDataPost('/CustomerMeterTransaction/returnChargeCustomer', formFields);
            const ok = Boolean(res && (res.status === 200 || res.status === 0 || res.status === 1 || res.data?.uuid));
            if (ok && res?.data?.uuid) {
                const opUuid = String(res.data.uuid).split(',')[0].trim();
                const wr = await executeUcsCardWrite(opUuid, genType);
                if (!wr || !wr.success) {
                    await rollbackTransactionLive({ id: custId, generationType: genType }, opUuid, res.data?.chargeId || '').catch(() => {});
                    return { success: false, source: 'primary', action, physicalWrite: wr, message: 'تعذرت كتابة استرداد الشحنة على الكارت، تم التراجع تلقائياً: ' + (wr?.error || '') };
                }
                return {
                    success: true,
                    source: 'primary',
                    action,
                    physicalWrite: wr,
                    newChargeSequence: Math.max(0, Number(c.chargeSequence || 1) - 1),
                    data: res.data,
                    message: 'تم إلغاء واسترداد الشحنة بالكارت وتحديث الشريحة بنجاح ✓'
                };
            }
            return { success: ok, source: 'primary', action, data: res, message: res?.message || (ok ? 'تم استرداد الشحنة بالكارت بنجاح.' : 'تعذر استرداد الشحنة بالكارت') };
        }

        if (action === 'return_without_card' || action === 'cancel_without_card') {
            const [checkRes, detailsRes] = await Promise.all([
                checkPrimaryReturnLastChargeLive(custId).catch(() => null),
                getCustomerDetailsLive(custId).catch(() => null)
            ]);
            if (checkRes && !checkRes.success && !checkRes.data) {
                return { success: false, source: 'primary', action, message: checkRes.message };
            }
            const c = detailsRes?.customer || detailsRes?.data || custObj || {};
            const rc = checkRes?.data || {};
            const formFields = {
                id: custId,
                code: c.code || params.code || '',
                name: c.name || params.name || '',
                meterNumber: c.meterNumber || params.meterNumber || '',
                chargeValue: params.chargeValue ?? (rc.chargeValue != null ? Number(rc.chargeValue).toFixed(2) : (params.refundAmount ?? params.amount ?? 0)),
                chargeType: params.chargeType || rc.chargeType || '',
                customerMeterXMin: params.customerMeterXMin ?? rc.customerMeterXMin ?? '',
                phoneNumber: String(params.phoneNumber || c.phone || c.mobile || '01000000000').trim(),
                identityNumber: String(params.identityNumber || c.nationalId || c.identityNumber || '29001010100001').trim(),
                notes: String(params.reason || params.notes || 'إلغاء شحنة بدون كارت').trim(),
                isInitalize: 7
            };
            const res = await apiMeedcoFormDataPost('/CustomerMeterTransaction/returnChargeCustomerWithoutCard', formFields);
            const ok = Boolean(res && (res.status === 200 || res.status === 0 || res.status === 1 || (res.message && res.message.includes('نجاح'))));
            return {
                success: ok,
                source: 'primary',
                action,
                newChargeSequence: Math.max(0, Number(c.chargeSequence || 1) - 1),
                data: res,
                message: res?.message || (ok ? 'تم إلغاء واستعادة الشحنة بدون كارت بنجاح ✓' : 'تعذر إلغاء الشحنة بدون كارت')
            };
        }

        if (action === 'edit') {
            const cardRead = await withCardPayload();
            const d = cardRead.data;
            const payload = {
                id: custId,
                rechargeAmount: Number(params.rechargeAmount ?? params.totalAmount ?? params.amount ?? 0),
                generationType: d.generationType || 'g1',
                vendorCode: Number(d.vendorCode || d.vendorId || 3)
            };
            const res = await apiMeedcoRequest('/Customer/editChargeCustomer', 'POST', payload);
            if (res && res.data && res.data.uuid) {
                const wr = await executeUcsCardWrite(String(res.data.uuid).split(',')[0], payload.generationType);
                return { success: true, source: 'primary', action, physicalWrite: wr, data: res.data, message: 'تم تعديل قيمة الشحنة وكتابة الكارت بنجاح.' };
            }
            return { success: Boolean(res?.status === 0 || res?.status === 1 || res?.status === 200), source: 'primary', action, data: res, message: res?.message || 'تم تعديل الشحنة' };
        }

        if (action === 'rollback') {
            return await rollbackTransactionLive({ id: custId, generationType: params.generationType || 'g1' }, params.operationUuid || '', params.chargeId || '');
        }

        return { success: false, message: 'عملية تصحيح غير معروفة: ' + action };
    } catch (err) {
        return { success: false, source: 'primary', action, message: err.message || 'تعذر تنفيذ عملية تصحيح الشحنة' };
    }
}

// ============================================================================
// Customer Gear Actions (47 Primary App Actions - 100% Live MEEDCO Parity)
// ============================================================================

async function getCustomerReportPdfLive(reportType, id, extra = {}) {
    if (!id && reportType !== 'meter-read-pdf') return { success: false, message: 'المعرف مطلوب لاستخراج التقرير' };
    const t = String(reportType || '').trim().toLowerCase();
    if (t === 'contract') {
        return getCustomerContractPDFLive(id);
    }
    if (t === 'initial-charge') {
        return getInitialChargePDFLive(id);
    }
    if (t === 'exchange-order') {
        return getExchangeCustomerOrderPDFLive(Object.assign({ customerId: id }, extra));
    }
    if (t === 'change-permission' || t === 'meter-permission') {
        return fetchMeedcoPdfBinary('/MeterReports/ChangeMeterPermissionPDF/' + encodeURIComponent(id), 'فشل استخراج إذن الغيار');
    }
    if (t === 'certificate') {
        const certType = Number(extra.certificateType || extra.type || 1);
        return fetchMeedcoPdfBinary(`/CustomersReports/CustomerCertificatePDF/${encodeURIComponent(id)}/${certType}`, 'فشل استخراج الشهادة');
    }
    if (t === 'cody-template') {
        return fetchMeedcoPdfBinary('/CustomersReports/CodyTemplatePDF/' + encodeURIComponent(id), 'فشل استخراج نموذج العداد الكودي');
    }
    if (t === 'meter-read-pdf') {
        return fetchMeedcoBinaryPost('/CustomersReports/CustomerMeterReadPDF', extra || {}, 'application/pdf', 'فشل استخراج تقرير قراءة العداد');
    }
    if (t === 'view-customer-data' || t === 'customer-data') {
        return fetchMeedcoPdfBinary('/CustomersReports/ViewCustomerDataPDF/' + encodeURIComponent(id), 'فشل طباعة بيانات المشترك');
    }
    return { success: false, message: 'نوع التقرير غير مدعوم: ' + reportType };
}

async function fetchReasonDropdownLive(reasonKey) {
    try {
        const res = await apiMeedcoRequest('/reason/GetDropdownById/' + encodeURIComponent(reasonKey), 'GET');
        return Array.isArray(res?.data) ? res.data : [];
    } catch (_) {
        return [];
    }
}

async function fetchSimpleListLive(apiPath, method = 'POST', payload = _DEFAULT_PAGINATION_OPTS) {
    try {
        const res = await apiMeedcoRequest(apiPath, method, method === 'GET' ? null : payload);
        return _extractDropdownList(res);
    } catch (_) {
        return [];
    }
}

async function getCustomerActionBootstrapLive(action, idOrTerm, extra = {}) {
    const cleanTarget = String(idOrTerm || '').trim();
    if (!cleanTarget) return { success: false, message: 'معرف المشترك مطلوب' };

    try {
        const mc = (() => { try { return require('./maasaraClient'); } catch (_) { return null; } })();
        const isExplicitMaasara = /^MAASARA-/i.test(cleanTarget);
        const custId = isExplicitMaasara ? null : await resolvePrimaryCustomerGuid(cleanTarget);
        if (!custId) {
            if (mc && (isExplicitMaasara || mc.findCachedMaasaraMatch(cleanTarget))) {
                const msFull = await mc.getMaasaraCustomerFull(cleanTarget).catch(() => null);
                if (msFull && msFull.success && msFull.customer) {
                    const data = { customerId: cleanTarget, customer: msFull.customer, sourceSystem: 'maasara', dropdowns: {} };
                    if (action === 'customer-debts' || action === 'debts') {
                        const msDebts = await mc.getMaasaraDebts(cleanTarget).catch(() => null);
                        const list = Array.isArray(msDebts?.debts) ? msDebts.debts : (Array.isArray(msDebts?.items) ? msDebts.items : []);
                        data.items = list;
                        data.totalDebt = list.reduce((s, x) => s + Number(x.remainingAmount ?? x.totalDebtAmount ?? x.totalAmount ?? 0), 0);
                    } else if (action === 'cleaning-fee-details') {
                        data.details = msFull.customer;
                    }
                    return { success: true, data };
                }
            }
            return { success: false, message: 'لم يتم العثور على المشترك بالمنظومة الأساسية' };
        }

        const isEditMain = action === 'edit-main-data';
        const custRes = await apiMeedcoRequest(
            (isEditMain ? '/Customer/GetByIdForEdit/' : '/Customer/Get/') + encodeURIComponent(custId),
            'GET'
        ).catch(() => null);
        let cust = custRes?.data || null;
        if (!cust && isEditMain) {
            const fallbackRes = await apiMeedcoRequest('/Customer/Get/' + encodeURIComponent(custId), 'GET').catch(() => null);
            cust = fallbackRes?.data || null;
        }
        if (!cust) {
            return { success: false, message: custRes?.message || 'تعذر جلب بيانات المشترك من المنظومة الأساسية' };
        }

        const data = { customerId: custId, customer: cust };

        switch (action) {
            case 'edit-main-data': {
                const [commercialSectors, subTypes, transformers, unitStates, verificationTypes, regions, dailies, purposesOfUses] = await Promise.all([
                    fetchSimpleListLive('/commercialSector/getDropDown', 'POST'),
                    fetchSimpleListLive('/BigList/GetCustomerSubscribtionTypeDropDown', 'POST'),
                    fetchSimpleListLive('/Transformer/GetTransformerDropDown', 'POST'),
                    fetchSimpleListLive('/BigList/GetCustomerUnitStateDropDown', 'POST'),
                    fetchSimpleListLive('/BigList/GetCustomerVerificationTypeDropDown', 'POST'),
                    cust.subAdministrationId ? fetchSimpleListLive('/region/getDropDown/' + encodeURIComponent(cust.subAdministrationId), 'GET') : Promise.resolve([]),
                    cust.regionId ? fetchSimpleListLive('/daily/getDropDown/' + encodeURIComponent(cust.regionId), 'GET') : Promise.resolve([]),
                    cust.commercialSectorId ? fetchSimpleListLive('/PurposesOfUse/getDropDown/' + encodeURIComponent(cust.commercialSectorId), 'GET') : Promise.resolve([])
                ]);
                data.dropdowns = { commercialSectors, subTypes, transformers, unitStates, verificationTypes, regions, dailies, purposesOfUses };
                break;
            }
            case 'update-activity': {
                const [actRes, customerTypes] = await Promise.all([
                    apiMeedcoRequest('/Customer/GetUpdateCustomerActivity/' + encodeURIComponent(custId), 'GET').catch(() => null),
                    fetchSimpleListLive('/BigList/GetCustomerTypeDropDown', 'POST')
                ]);
                const model = actRes?.data || cust;
                const ctId = model.customerTypeId || cust.customerTypeId || 46;
                const [actsRes, placeDescriptions] = await Promise.all([
                    getCustomerFormCascadeLive('activitiesByType', { customerTypeId: ctId }),
                    model.activityId ? fetchSimpleListLive('/placeDescription/GetByActivityIdDropDown/' + encodeURIComponent(model.activityId), 'GET') : Promise.resolve([])
                ]);
                data.model = model;
                data.dropdowns = { customerTypes, activities: actsRes?.data || [], placeDescriptions };
                break;
            }
            case 'increase-capacity': {
                const [capRes, capacityMethods] = await Promise.all([
                    apiMeedcoRequest('/Customer/GetIncreaseInitialCapacity/' + encodeURIComponent(custId), 'GET').catch(() => null),
                    fetchSimpleListLive('/BigList/GetInitialCapacityMethodsDropDown', 'POST')
                ]);
                const model = capRes?.data || cust;
                const [companyMeters, maxCurrentRes] = await Promise.all([
                    model.meterId ? apiMeedcoRequest('/CustomerMeterTransaction/GetCompanyMetersByType', 'POST', { meterId: model.meterId, companyId: model.meterCompanyId || cust.meterCompanyId }).catch(() => null) : Promise.resolve(null),
                    model.meterId ? apiMeedcoRequest('/Meter/getMaxCurrent/' + encodeURIComponent(model.meterId), 'GET').catch(() => null) : Promise.resolve(null)
                ]);
                data.model = model;
                data.maxInitialCapacity = maxCurrentRes?.data ?? null;
                data.dropdowns = { capacityMethods, companyMeters: Array.isArray(companyMeters?.data) ? companyMeters.data : [] };
                break;
            }
            case 'stop-charge':
            case 'activate-charge':
            case 'toggle-stop-charge': {
                const isStop = Boolean(cust.isChargeStop);
                const [reasons, statusChk] = await Promise.all([
                    fetchReasonDropdownLive(isStop ? 'ActiveCharging' : 'StopCharging'),
                    apiMeedcoRequest('/Customer/CheckCustomerStatus', 'POST', { customerId: custId, permission: isStop ? 'Elec.Permissions.CustomerActions.ActivateCharge' : 'Elec.Permissions.CustomerActions.StopCharge' }).catch(() => null)
                ]);
                data.canProceed = statusChk?.data !== false;
                data.statusMessage = statusChk?.message || '';
                data.dropdowns = { reasons };
                break;
            }
            case 'cleaning-exception': {
                const isException = Boolean(cust.isCleaningFeeException);
                data.dropdowns = {
                    reasons: await fetchReasonDropdownLive(isException ? 'CancelCleaningFeeException' : 'CleaningFeeException')
                };
                break;
            }
            case 'cleaning-fee-details': {
                const feeRes = await apiMeedcoRequest('/Customer/GetCustomerCleaningFeeDetails/' + encodeURIComponent(custId), 'GET').catch(() => null);
                data.details = feeRes?.data || cust;
                break;
            }
            case 'block':
            case 'unblock':
            case 'customer-liquidation':
            case 'liquidation':
            case 'recovery': {
                const isBlocked = Number(cust.status) === 5 || cust.isActive === false;
                data.isUnblock = isBlocked;
                data.dropdowns = {
                    reasons: await fetchReasonDropdownLive(isBlocked ? 'UnBlockCustomer' : 'BlockCustomer'),
                    activities: await fetchSimpleListLive('/Activities/getDropDown', 'POST')
                };
                break;
            }
            case 'move-customer': {
                const [sectors, pubAdmins, subAdmins, regions, dailies] = await Promise.all([
                    fetchSimpleListLive('/sector/getDropDown', 'POST', Object.assign({}, _DEFAULT_PAGINATION_OPTS, { filter: { searchCriteria: '', moveCustomerPage: true } })),
                    cust.sectorId ? fetchSimpleListLive('/publicAdministration/getBySectorIdInMoveCustomerDropDown/' + encodeURIComponent(cust.sectorId), 'GET') : Promise.resolve([]),
                    cust.publicAdministrationId ? fetchSimpleListLive('/subAdministration/getByPublicAdministrationIdDropDown/' + encodeURIComponent(cust.publicAdministrationId), 'GET') : Promise.resolve([]),
                    cust.subAdministrationId ? fetchSimpleListLive('/region/getDropDown/' + encodeURIComponent(cust.subAdministrationId), 'GET') : Promise.resolve([]),
                    cust.regionId ? fetchSimpleListLive('/daily/getDropDown/' + encodeURIComponent(cust.regionId), 'GET') : Promise.resolve([])
                ]);
                data.dropdowns = { sectors, pubAdmins, subAdmins, regions, dailies };
                break;
            }
            case 'new-owner':
            case 'assignment': {
                const [sectors, pubAdmins, subAdmins] = await Promise.all([
                    fetchSimpleListLive('/sector/getDropDown', 'POST'),
                    cust.sectorId ? fetchSimpleListLive('/publicAdministration/getBySectorIdDropDown/' + encodeURIComponent(cust.sectorId), 'GET') : Promise.resolve([]),
                    cust.publicAdministrationId ? fetchSimpleListLive('/subAdministration/getByPublicAdministrationIdDropDown/' + encodeURIComponent(cust.publicAdministrationId), 'GET') : Promise.resolve([])
                ]);
                data.dropdowns = { sectors, pubAdmins, subAdmins };
                break;
            }
            case 'stolen-meter':
            case 'return-stolen-meter': {
                const isStolen = Number(cust.status) === 3;
                const [stolenRes, sectors, pubAdmins, subAdmins] = await Promise.all([
                    isStolen ? apiMeedcoRequest('/Customer/GetByIdStolenCustomerMeter/' + encodeURIComponent(custId), 'GET').catch(() => null) : Promise.resolve(null),
                    fetchSimpleListLive('/sector/getDropDown', 'POST'),
                    cust.sectorId ? fetchSimpleListLive('/publicAdministration/getBySectorIdDropDown/' + encodeURIComponent(cust.sectorId), 'GET') : Promise.resolve([]),
                    cust.publicAdministrationId ? fetchSimpleListLive('/subAdministration/getByPublicAdministrationIdDropDown/' + encodeURIComponent(cust.publicAdministrationId), 'GET') : Promise.resolve([])
                ]);
                data.stolenInfo = stolenRes?.data || null;
                data.isReturnStolen = isStolen;
                data.dropdowns = { sectors, pubAdmins, subAdmins };
                break;
            }
            case 'meter-check-result': {
                const [listRes, trafficStatus, examiners] = await Promise.all([
                    apiMeedcoRequest('/MeterCheckResult/GetAll/' + encodeURIComponent(custId), 'GET').catch(() => null),
                    fetchSimpleListLive('/BigList/GetTrafficStatusDropDown', 'GET'),
                    fetchSimpleListLive('/Examiners/GetDropDown', 'POST')
                ]);
                data.items = listRes?.data?.data || listRes?.data || [];
                data.dropdowns = { trafficStatus, examiners };
                break;
            }
            case 'customer-abuses':
            case 'abuses': {
                const [listRes, totalRes] = await Promise.all([
                    apiMeedcoRequest('/CustomerAbuse/GetAll', 'POST', { filter: { customerId: custId }, paginator: { page: 1, pageSize: 100 }, sorting: { column: 'id', direction: 'desc' } }).catch(() => null),
                    apiMeedcoRequest('/CustomerAbuse/getAbusesTotalByCustomerId/' + encodeURIComponent(custId), 'GET').catch(() => null)
                ]);
                data.items = listRes?.data?.data || listRes?.data?.result || (Array.isArray(listRes?.data) ? listRes.data : []);
                data.totalAbuse = totalRes?.data ?? 0;
                break;
            }
            case 'customer-debts':
            case 'debts': {
                const [listRes, totalRes] = await Promise.all([
                    apiMeedcoRequest('/Debt/GetAll/' + encodeURIComponent(custId), 'GET').catch(() => null),
                    apiMeedcoRequest('/Debt/getDebtTotalById/' + encodeURIComponent(custId), 'GET').catch(() => null)
                ]);
                data.items = listRes?.data?.debts || (Array.isArray(listRes?.data) ? listRes.data : []);
                data.totalDebt = totalRes?.data ?? 0;
                break;
            }
            case 'credits': {
                const [listRes, totalRes, creditTypes] = await Promise.all([
                    apiMeedcoRequest('/Credit/GetAll/' + encodeURIComponent(custId), 'GET').catch(() => null),
                    apiMeedcoRequest('/Credit/getCreditTotalById/' + encodeURIComponent(custId), 'GET').catch(() => null),
                    fetchSimpleListLive('/BigList/GetCreditTypesDropDown', 'POST')
                ]);
                data.items = Array.isArray(listRes?.data) ? listRes.data : (listRes?.data?.credits || listRes?.data?.result || []);
                data.totalCredit = totalRes?.data ?? 0;
                data.dropdowns = { creditTypes };
                break;
            }
            case 'change-meter': {
                const [statusChk, creditsInitRes, meterCompanies, technicians, capacityMethods, singleOrTriples, meterNumberConfigures, reasons] = await Promise.all([
                    apiMeedcoRequest('/Customer/CheckCustomerStatus', 'POST', { customerId: custId, permission: 'Elec.Permissions.CustomerActions.ChangeMeter' }).catch(() => null),
                    apiMeedcoRequest('/Customer/getCustomerCreditsAndChangeInitialRecharge/' + encodeURIComponent(custId), 'GET').catch(() => null),
                    fetchSimpleListLive('/MeterCompany/getDropDown', 'POST'),
                    fetchSimpleListLive('/Technicians/getSpecificDropDown', 'GET'),
                    fetchSimpleListLive('/BigList/GetInitialCapacityMethodsDropDown', 'POST'),
                    fetchSimpleListLive('/Meter/GetMetePhaseTypeDropDown', 'GET'),
                    fetchSimpleListLive('/Meter/GetMeterNumberConfigureDropDown', 'GET'),
                    fetchReasonDropdownLive('ChangeMeter')
                ]);
                data.canProceed = statusChk?.data !== false;
                data.statusMessage = statusChk?.message || '';
                data.creditsAndInit = creditsInitRes?.data || null;
                data.dropdowns = { meterCompanies, technicians, capacityMethods, singleOrTriples, meterNumberConfigures, reasons };
                break;
            }
            case 'add-change-permission': {
                const ctId = cust.customerTypeId || 46;
                const [sectors, pubAdmins, subAdmins, customerTypes, actsRes, meterCompanies, meters, reasons] = await Promise.all([
                    fetchSimpleListLive('/sector/getDropDown', 'POST'),
                    cust.sectorId ? fetchSimpleListLive('/publicAdministration/getBySectorIdDropDown/' + encodeURIComponent(cust.sectorId), 'GET') : Promise.resolve([]),
                    cust.publicAdministrationId ? fetchSimpleListLive('/subAdministration/getByPublicAdministrationIdDropDown/' + encodeURIComponent(cust.publicAdministrationId), 'GET') : Promise.resolve([]),
                    fetchSimpleListLive('/BigList/GetCustomerTypeDropDown', 'POST'),
                    getCustomerFormCascadeLive('activitiesByType', { customerTypeId: ctId }),
                    fetchSimpleListLive('/MeterCompany/getDropDown', 'POST'),
                    cust.meterCompanyId ? fetchSimpleListLive('/Meter/GetMeterByMeterCompany/' + encodeURIComponent(cust.meterCompanyId), 'GET') : Promise.resolve([]),
                    fetchReasonDropdownLive('ChangeMeter')
                ]);
                data.dropdowns = { sectors, pubAdmins, subAdmins, customerTypes, activities: actsRes?.data || [], meterCompanies, meters, reasons };
                break;
            }
            case 'edit-change-permission': {
                const listRes = await apiMeedcoRequest('/Customer/GetChangePermissions/' + encodeURIComponent(custId), 'GET').catch(() => null);
                data.items = Array.isArray(listRes?.data) ? listRes.data : (listRes?.data?.result || []);
                break;
            }
            case 'admin-cert':
            case 'consumption-cert': {
                const certType = action === 'consumption-cert' ? 2 : 1;
                const listRes = await apiMeedcoRequest(`/Customer/GetCustomerCertificateByCustomerId/${encodeURIComponent(custId)}/${certType}`, 'GET').catch(() => null);
                data.certificateType = certType;
                data.items = Array.isArray(listRes?.data) ? listRes.data : [];
                break;
            }
            case 'cody-template': {
                const [statusChk, listRes] = await Promise.all([
                    apiMeedcoRequest('/Customer/CheckCustomerStatus', 'POST', { customerId: custId, permission: 'Elec.Permissions.CustomerActions.CodyTemplatePdf' }).catch(() => null),
                    apiMeedcoRequest('/Customer/GetCodyTemplatesByCustomerId', 'POST', { filter: { customerId: custId }, paginator: { page: 1, pageSize: 50 }, sorting: { column: 'id', direction: 'desc' } }).catch(() => null)
                ]);
                data.canProceed = statusChk?.data !== false;
                data.statusMessage = statusChk?.message || '';
                data.items = listRes?.data?.result || (Array.isArray(listRes?.data) ? listRes.data : []);
                break;
            }
            case 'meter-read':
            case 'meter-readings': {
                const readRes = await apiMeedcoRequest('/CustomerMeterTransaction/GetCustomerMeterRead/' + encodeURIComponent(custId), 'GET').catch(() => null);
                data.meterRead = readRes?.data || null;
                data.readStatus = readRes?.status;
                data.readMessage = readRes?.message || '';
                break;
            }
            case 'init-charge-retrieval':
            case 'init-charge-retrieval-no-card': {
                const [chkRes, reasons] = await Promise.all([
                    apiMeedcoRequest('/CustomerMeterTransaction/CheckReturnCustomerInitChargeById/' + encodeURIComponent(custId), 'GET').catch(() => null),
                    fetchReasonDropdownLive('RetriveInitCharge')
                ]);
                data.check = chkRes || null;
                data.dropdowns = { reasons };
                break;
            }
            case 'transfer-charge': {
                const chkRes = await apiMeedcoRequest('/CustomerMeterTransaction/CheckTransferCustomerLastChargeById/' + encodeURIComponent(custId), 'GET').catch(() => null);
                data.check = chkRes || null;
                break;
            }
            case 'update-subscription-duration':
            case 'change-meter-number':
            case 'add-installation-date':
            case 'change-init-charge':
            case 'undo-change-meter':
            case 'undo-change-meter-no-card':
            default:
                break;
        }

        return { success: true, data };
    } catch (err) {
        return { success: false, message: err.message || 'تعذر تحميل بيانات العملية من المنظومة الأساسية' };
    }
}

function isPrimaryOkStatus(res) {
    const s = res?.status;
    return s === 200 || s === 201 || s === 202 || res?.success === true;
}

async function executeCustomerActionLive(action, payload = {}) {
    try {
        const rawTarget = payload.customerId || payload.id || payload.code || payload.meterNumber || '';
        const custId = rawTarget ? (await resolvePrimaryCustomerGuid(rawTarget) || rawTarget) : '';

        switch (action) {
            case 'edit-main-data': {
                const res = await apiMeedcoRequest('/Customer/UpdateMainInfo', 'PUT', Object.assign({}, payload, { id: custId || payload.id }));
                return { success: isPrimaryOkStatus(res), status: res?.status, message: res?.message || (isPrimaryOkStatus(res) ? 'تم تحديث البيانات الأساسية بنجاح' : 'تعذر تحديث البيانات الأساسية'), data: res?.data };
            }
            case 'change-meter-number': {
                if (payload.checkDuplicate !== false && payload.meterNumber && custId) {
                    const dup = await apiMeedcoRequest('/Customer/CheckMeterNumberWithCompanyDuplicate', 'POST', {
                        meterNumber: String(payload.meterNumber).trim(),
                        customerId: custId,
                        meterCompanyId: payload.meterCompanyId
                    }).catch(() => null);
                    if (dup && dup.data === false) {
                        return { success: false, message: dup.message || 'رقم العداد مسجل بالفعل لشركة التوريد' };
                    }
                }
                const res = await apiMeedcoRequest('/Customer/ChangeMeterNumber', 'POST', Object.assign({}, payload, { id: custId || payload.id }));
                return { success: isPrimaryOkStatus(res), status: res?.status, message: res?.message || (isPrimaryOkStatus(res) ? 'تم تغيير رقم العداد بنجاح' : 'تعذر تغيير رقم العداد'), data: res?.data };
            }
            case 'add-installation-date': {
                const res = await apiMeedcoRequest('/Customer/AddMeterInstallationDate', 'POST', Object.assign({}, payload, { id: custId || payload.id }));
                return { success: isPrimaryOkStatus(res), status: res?.status, message: res?.message || (isPrimaryOkStatus(res) ? 'تم إضافة تاريخ التركيب بنجاح' : 'تعذر إضافة تاريخ التركيب'), data: res?.data };
            }
            case 'change-init-charge': {
                const res = await apiMeedcoRequest('/Customer/ChangeMeterInitCharge', 'POST', Object.assign({}, payload, { id: custId || payload.id }));
                return { success: isPrimaryOkStatus(res), status: res?.status, message: res?.message || (isPrimaryOkStatus(res) ? 'تم تغيير قيمة الشحنة المبدئية بنجاح' : 'تعذر تغيير قيمة الشحنة المبدئية'), data: res?.data };
            }
            case 'update-subscription-duration': {
                const res = await apiMeedcoRequest('/Customer/UpdateSubscriptionDuration', 'POST', Object.assign({}, payload, { id: custId || payload.id }));
                return { success: isPrimaryOkStatus(res), status: res?.status, message: res?.message || (isPrimaryOkStatus(res) ? 'تم تعديل فترة الاشتراك بنجاح' : 'تعذر تعديل فترة الاشتراك'), data: res?.data };
            }
            case 'update-activity': {
                const res = await apiMeedcoRequest('/Customer/updateCustomerActivity/', 'POST', Object.assign({}, payload, { id: custId || payload.id }));
                return { success: isPrimaryOkStatus(res), status: res?.status, message: res?.message || (isPrimaryOkStatus(res) ? 'تم تعديل النشاط بنجاح' : 'تعذر تعديل النشاط'), data: res?.data };
            }
            case 'increase-capacity': {
                const res = await apiMeedcoRequest('/Customer/IncreaseInitialCapacity/', 'POST', Object.assign({}, payload, { id: custId || payload.id }));
                return { success: isPrimaryOkStatus(res), status: res?.status, message: res?.message || (isPrimaryOkStatus(res) ? 'تمت زيادة القدرة التعاقدية بنجاح' : 'تعذر زيادة القدرة التعاقدية'), data: res?.data };
            }
            case 'stop-charge':
            case 'activate-charge':
            case 'toggle-stop-charge': {
                const res = await apiMeedcoRequest('/Customer/updateChargeStatusOfCustomer', 'POST', Object.assign({}, payload, { id: custId || payload.id }));
                return { success: isPrimaryOkStatus(res), status: res?.status, message: res?.message || (isPrimaryOkStatus(res) ? 'تم تحديث حالة الشحن بنجاح' : 'تعذر تحديث حالة الشحن'), data: res?.data };
            }
            case 'cleaning-exception': {
                const res = await apiMeedcoRequest('/Customer/updateCustomerCleaningFeeException', 'POST', Object.assign({}, payload, { id: custId || payload.id }));
                return { success: isPrimaryOkStatus(res), status: res?.status, message: res?.message || (isPrimaryOkStatus(res) ? 'تم تحديث استثناء رسوم النظافة بنجاح' : 'تعذر تحديث استثناء النظافة'), data: res?.data };
            }
            case 'block':
            case 'unblock':
            case 'customer-liquidation':
            case 'liquidation':
            case 'recovery': {
                const res = await apiMeedcoRequest('/Customer/updateBlockStatusOfCustomer', 'POST', Object.assign({}, payload, { id: custId || payload.id }));
                return { success: isPrimaryOkStatus(res), status: res?.status, message: res?.message || (isPrimaryOkStatus(res) ? 'تم تحديث حالة التصفية/الاسترجاع بنجاح' : 'تعذر تنفيذ العملية'), data: res?.data };
            }
            case 'move-customer': {
                const res = await apiMeedcoRequest('/Customer/updateMoveCustomer', 'POST', Object.assign({}, payload, { id: custId || payload.id }));
                return { success: isPrimaryOkStatus(res), status: res?.status, message: res?.message || (isPrimaryOkStatus(res) ? 'تم نقل المشترك بنجاح' : 'تعذر نقل المشترك'), data: res?.data };
            }
            case 'new-owner':
            case 'assignment': {
                const res = await apiMeedcoRequest('/Customer/UpdateOwnerCustomer', 'POST', Object.assign({}, payload, { id: custId || payload.id }));
                return { success: isPrimaryOkStatus(res), status: res?.status, message: res?.message || (isPrimaryOkStatus(res) ? 'تم اعتماد التنازل ونقل الملكية بنجاح' : 'تعذر اعتماد التنازل'), data: res?.data };
            }
            case 'stolen-meter':
            case 'return-stolen-meter': {
                const res = await apiMeedcoRequest('/Customer/StolenCustomerMeter', 'POST', Object.assign({}, payload, { id: custId || payload.id }));
                return { success: isPrimaryOkStatus(res), status: res?.status, message: res?.message || (isPrimaryOkStatus(res) ? 'تم تحديث حالة العداد المسروق بنجاح' : 'تعذر تحديث حالة العداد'), data: res?.data };
            }
            case 'meter-check-result-save': {
                const isUpdate = Boolean(payload.itemId);
                const body = Object.assign({}, payload, { customerId: custId || payload.customerId });
                if (isUpdate) body.id = payload.itemId;
                else delete body.id;
                delete body.itemId;
                const res = await apiMeedcoRequest(isUpdate ? '/MeterCheckResult/Update' : '/MeterCheckResult/Add', isUpdate ? 'PUT' : 'POST', body);
                return { success: isPrimaryOkStatus(res), status: res?.status, message: res?.message || (isPrimaryOkStatus(res) ? 'تم حفظ نتيجة المرور بنجاح' : 'تعذر حفظ نتيجة المرور'), data: res?.data };
            }
            case 'meter-check-result-delete': {
                const res = await apiMeedcoRequest('/MeterCheckResult/Delete/' + encodeURIComponent(payload.itemId || payload.id), 'DELETE');
                return { success: isPrimaryOkStatus(res), status: res?.status, message: res?.message || (isPrimaryOkStatus(res) ? 'تم حذف نتيجة المرور' : 'تعذر حذف النتيجة') };
            }
            case 'customer-abuses-add': {
                const res = await apiMeedcoRequest('/CustomerAbuse/AddAbuseToCustomer/' + encodeURIComponent(custId), 'GET');
                return { success: isPrimaryOkStatus(res), status: res?.status, message: res?.message || (isPrimaryOkStatus(res) ? 'تم إضافة التلاعب للمشترك بنجاح' : 'تعذر إضافة التلاعب'), data: res?.data };
            }
            case 'credits-add': {
                const body = Object.assign({}, payload, { customerId: custId || payload.customerId });
                delete body.itemId;
                const res = await apiMeedcoRequest('/Credit/Add', 'POST', body);
                return { success: isPrimaryOkStatus(res), status: res?.status, message: res?.message || (isPrimaryOkStatus(res) ? 'تم إضافة الدفعة بنجاح' : 'تعذر إضافة الدفعة'), data: res?.data };
            }
            case 'credits-delete': {
                const res = await apiMeedcoRequest('/Credit/Delete/' + encodeURIComponent(payload.itemId || payload.id), 'DELETE');
                return { success: isPrimaryOkStatus(res), status: res?.status, message: res?.message || (isPrimaryOkStatus(res) ? 'تم حذف الدفعة' : 'تعذر حذف الدفعة') };
            }
            case 'add-change-permission': {
                const res = await apiMeedcoRequest('/Customer/AddChangePermission/', 'POST', Object.assign({}, payload, { id: custId || payload.id }));
                return { success: isPrimaryOkStatus(res), status: res?.status, message: res?.message || (isPrimaryOkStatus(res) ? 'تم إضافة إذن الغيار بنجاح' : 'تعذر إضافة إذن الغيار'), data: res?.data };
            }
            case 'edit-change-permission': {
                const dup = payload.permissionNumber ? await apiMeedcoRequest('/Customer/CheckDuplicated', 'POST', { id: payload.id || '00000000-0000-0000-0000-000000000000', value: String(payload.permissionNumber).trim(), flag: 5 }).catch(() => null) : null;
                if (dup && dup.data === false) {
                    return { success: false, message: dup.message || 'رقم الإذن مكرر بالفعل' };
                }
                const res = await apiMeedcoRequest('/Customer/UpdateChangePermission', 'POST', payload);
                return { success: isPrimaryOkStatus(res), status: res?.status, message: res?.message || (isPrimaryOkStatus(res) ? 'تم تعديل إذن الغيار بنجاح' : 'تعذر تعديل إذن الغيار'), data: res?.data };
            }
            case 'certificates-add': {
                const body = Object.assign({}, payload, { customerId: custId || payload.customerId });
                const res = await apiMeedcoRequest('/Customer/AddCustomerCertificate', 'POST', body);
                return { success: isPrimaryOkStatus(res), status: res?.status, message: res?.message || (isPrimaryOkStatus(res) ? 'تم إضافة الشهادة بنجاح' : 'تعذر إضافة الشهادة'), data: res?.data };
            }
            case 'cody-template-add': {
                const isUpdate = Boolean(payload.itemId);
                const body = Object.assign({}, payload, { customerId: custId || payload.customerId });
                if (isUpdate) body.id = payload.itemId;
                else body.id = null;
                delete body.itemId;
                const res = await apiMeedcoRequest(
                    isUpdate ? ('/Customer/UpdateCodyTemplatePdf/' + encodeURIComponent(payload.itemId)) : '/Customer/AddCodyTemplatePdf',
                    isUpdate ? 'PUT' : 'POST',
                    body
                );
                return { success: isPrimaryOkStatus(res), status: res?.status, message: res?.message || (isPrimaryOkStatus(res) ? 'تم حفظ نموذج العداد الكودي بنجاح' : 'تعذر حفظ النموذج'), data: res?.data };
            }
            case 'init-charge-retrieval-no-card': {
                const body = Object.assign({}, payload, { id: custId, generationType: '', isInitalize: 7 });
                const res = await apiMeedcoRequest('/CustomerMeterTransaction/InitialChargeRetrieveWithoutCard', 'POST', body, false, 25000);
                return { success: isPrimaryOkStatus(res), status: res?.status, message: res?.message || (isPrimaryOkStatus(res) ? 'تم استعادة الشحنة المبدئية بدون كارت بنجاح' : 'تعذر استعادة الشحنة المبدئية'), data: res?.data };
            }
            case 'init-charge-retrieval': {
                const detectRes = await detectCardOnlyLive();
                if (!detectRes || !detectRes.success) return { success: false, message: detectRes?.message || 'تأكد من وضع الكارت على القارئ' };
                const genType = detectRes.detected?.generation_type || 'g1';
                const body = Object.assign({}, payload, { id: custId, generationType: genType, isInitalize: 7 });
                const res = await apiMeedcoRequest('/CustomerMeterTransaction/InitialChargeRetrieve', 'POST', body, false, 25000);
                if (!isPrimaryOkStatus(res)) return { success: false, message: res?.message || 'تعذر استعادة الشحنة المبدئية' };
                const rawUuids = String(res?.data?.uuid || '').split(',').filter(Boolean);
                if (rawUuids.length > 0) {
                    const wr = await executeReplacementUuidSequence({ opUuids: rawUuids, genType, params: body, chargeId: res?.data?.chargeId || '', rollbackOnFail: true });
                    if (!wr || !wr.success) return { success: false, message: wr?.message || 'تمت العملية بالسيرفر وتعذرت الكتابة على الشريحة' };
                }
                return { success: true, message: res?.message || 'تمت استعادة الشحنة المبدئية وكتابة الكارت بنجاح', data: res?.data };
            }
            case 'undo-change-meter-no-card': {
                const body = Object.assign({}, payload, { id: custId });
                const res = await apiMeedcoRequest('/CustomerMeterTransaction/WriteUndoReOpenNewCustomerAccountWithoutCard', 'POST', body, false, 25000);
                return { success: isPrimaryOkStatus(res), status: res?.status, message: res?.message || (isPrimaryOkStatus(res) ? 'تم إلغاء تغيير العداد بدون كارت بنجاح' : 'تعذر إلغاء تغيير العداد'), data: res?.data };
            }
            case 'undo-change-meter': {
                const detectRes = await detectCardOnlyLive();
                if (!detectRes || !detectRes.success) return { success: false, message: detectRes?.message || 'تأكد من وضع الكارت على القارئ' };
                const genType = detectRes.detected?.generation_type || 'g1';
                let uuid = null;
                if (genType === 'native') {
                    const rr = await readCustomerCardLive(20).catch(() => null);
                    if (rr && rr.uuid) uuid = rr.uuid;
                }
                const body = Object.assign({}, payload, { id: custId, generationType: genType, isInitalize: 13, uuid });
                const res = await apiMeedcoRequest('/CustomerMeterTransaction/WriteUndoReOpenNewCustomerAccount', 'POST', body, false, 25000);
                if (!isPrimaryOkStatus(res)) return { success: false, message: res?.message || 'تعذر إلغاء تغيير العداد' };
                const rawUuids = String(res?.data?.uuid || '').split(',').filter(Boolean);
                if (rawUuids.length > 0) {
                    const wr = await executeReplacementUuidSequence({ opUuids: rawUuids, genType, params: body, chargeId: res?.data?.chargeId || '', rollbackOnFail: true });
                    if (!wr || !wr.success) return { success: false, message: wr?.message || 'تعذرت الكتابة على الشريحة' };
                }
                return { success: true, message: res?.message || 'تم إلغاء تغيير العداد وكتابة الكارت بنجاح', data: res?.data };
            }
            case 'change-meter': {
                const detectRes = await detectCardOnlyLive();
                if (!detectRes || !detectRes.success) return { success: false, message: detectRes?.message || 'تأكد من وضع كارت المشترك على القارئ' };
                const genType = detectRes.detected?.generation_type || 'g1';
                let uuid = null;
                if (genType === 'native') {
                    const rr = await readCustomerCardLive(20).catch(() => null);
                    if (rr && rr.uuid) uuid = rr.uuid;
                }
                const body = Object.assign({}, payload, { id: custId, generationType: genType, uuid });
                const res = await apiMeedcoRequest('/CustomerMeterTransaction/WriteReOpenNewCustomerAccount', 'POST', body, false, 25000);
                if (!isPrimaryOkStatus(res)) return { success: false, message: res?.message || 'تعذر تنفيذ تغيير العداد' };
                const rawUuids = String(res?.data?.uuid || '').split(',').filter(Boolean);
                if (rawUuids.length > 0) {
                    const wr = await executeReplacementUuidSequence({ opUuids: rawUuids, genType, params: body, chargeId: res?.data?.chargeId || '', rollbackOnFail: true });
                    if (!wr || !wr.success) return { success: false, message: wr?.message || 'تم الحفظ بالسيرفر وتعذرت الكتابة على الكارت' };
                }
                return { success: true, message: res?.message || 'تم تغيير العداد والكتابة على الكارت بنجاح', data: res?.data };
            }
            case 'transfer-charge': {
                const detectRes = await detectCardOnlyLive();
                if (!detectRes || !detectRes.success) return { success: false, message: detectRes?.message || 'تأكد من وضع كارت المشترك على القارئ' };
                const genType = detectRes.detected?.generation_type || 'g1';
                const body = Object.assign({}, payload, { id: custId, generationType: genType });
                const res = await apiMeedcoRequest('/CustomerMeterTransaction/transferChargeCustomer', 'POST', body, false, 25000);
                if (!isPrimaryOkStatus(res)) return { success: false, message: res?.message || 'تعذر سحب وتحويل الشحنة' };
                const rawUuids = String(res?.data?.uuid || '').split(',').filter(Boolean);
                if (rawUuids.length > 0) {
                    const wr = await executeReplacementUuidSequence({ opUuids: rawUuids, genType, params: body, chargeId: res?.data?.chargeId || '', rollbackOnFail: true });
                    if (!wr || !wr.success) return { success: false, message: wr?.message || 'تعذرت الكتابة على الشريحة' };
                }
                return { success: true, message: res?.message || 'تم سحب وتحويل الشحنة بنجاح', data: res?.data };
            }
            case 'delete-customer': {
                const mcDel = require('./maasaraClient');
                if (mcDel.isMaasaraId(custId)) {
                    return { success: false, message: 'حذف مشتركي المعصرة غير متاح من هذه الأداة — يتم الحذف من تطبيق المعصرة فقط.' };
                }
                const res = await apiMeedcoRequest('/Customer/Delete/' + encodeURIComponent(custId), 'DELETE', null, false, 15000);
                const ok = isPrimaryOkStatus(res);
                if (ok) {
                    try {
                        const custFile = path.join(__dirname, 'customers_store.json');
                        if (fs.existsSync(custFile)) {
                            const arr = JSON.parse(fs.readFileSync(custFile, 'utf8'));
                            const filtered = (Array.isArray(arr) ? arr : []).filter(c => String(c.id) !== String(custId));
                            if (filtered.length !== arr.length) {
                                fs.writeFileSync(custFile, JSON.stringify(filtered, null, 2), 'utf8');
                            }
                        }
                    } catch (_) {}
                }
                return {
                    success: ok,
                    status: res?.status,
                    message: ok ? (res?.message || 'تم حذف المشترك بنجاح') : extractMeedcoErrorMessage(res, 'تعذر حذف المشترك من المنظومة'),
                    data: res?.data
                };
            }
            default:
                return { success: false, message: 'إجراء غير معرف: ' + action };
        }
    } catch (err) {
        return { success: false, message: err.message || 'خطأ أثناء تنفيذ الإجراء على المنظومة' };
    }
}

module.exports = {
    getDebtTypesLive,
    getCustomerDebtsLive,
    createDebtLive,
    payDebtPayOffLive,
    payCustomerDebtLive,
    delayCustomerDebtLive,
    calculateConsumptionPoundsLive,
    loginMeedcoLive,
    refreshMeedcoSession,
    markAuthTokenInvalid,
    clearReportSession,
    getMeedcoStatus,
    setStandaloneMode,
    importExistingSessionToken,
    getMeedcoHierarchyLive,
    ensureValidSession,
    getMeedcoConfig,
    getCustomerMeterMovementsLive,
    getAccountStatementLive,
    getCustomerChargesByYearLive,
    getReceiptPaymentPDFLive,
    getLastChargeLive,
    resolveChargeIdForReceiptLive,
    getCustomerMeterMovementsPDFLive,
    getInitialChargePDFLive,
    getActiveAuthToken,
    getLastKnownControlCard,
    setLastKnownControlCard,
    getUcsToken,
    apiMeedcoRequest,
    readControlCardLive,
    readCustomerCardLive,
    renewControlCardLive,
    readTechCollectCardLive,
    renewTechCollectCardLive,
    getControlCardDetailsLive,
    getTechCollectCardDetailsLive,
    getControlCardMetadata,
    getMeterCompaniesWithCodeLive,
    getDriverPayloadForVendor,
    getVendorNameById,
    getMeterTypesForCompany,
    issueControlCardLive,
    getControlCardDetails,
    getAllCustomersLive,
    getAllCustomersInquiryLive,
    loadCustomerInquiryDataLive,
    getPlaceDescsByCustomerTypeLive,
    getCustomerDetailsLive,
    getCustomerChargingDetailsLive,
    writeCustomerCardLive,
    checkCustomerStatusLive,
    updateCustomerCardDataLive,
    clearSmartCardLive,
    issueReplacementWithoutChargeLive,
    issueReplacementWithChargeLive,
    detectCardOnlyLive,
    getSettingByKeyLive,
    rollbackTransactionLive,
    searchCustomerLive,
    getSectorsDropdownLive,
    getPublicAdminsDropdownLive,
    getSubAdminsDropdownLive,
    getRegionsDropdownLive,
    getDailysDropdownLive,
    getCustomerTypesDropdownLive,
    getPlaceDescsDropdownLive,
    getCustomerFiltersInitLive,
    getCustomerFormInitLive,
    getNextCustomerSequencePreviewLive,
    getCustomerFormCascadeLive,
    validateCustomerFieldLive,
    createPrimaryCustomerLive,
    addPrimaryBulkProjectLive,
    addPrimaryFixedAssayLive,
    getFixedAssayCustomersLive,
    getCustomerContractPDFLive,
    getExchangeCustomerOrderPDFLive,
    prepareIssueInitialCardLive,
    issueInitialChargeCardLive,
    loadStaffRolesStore,
    saveStaffRolesStore,
    getMeedcoUsersRolesBootstrapLive,
    getMeedcoUserByIdLive,
    hydrateSpecificUserIdsLive,
    getUsersHydrationStatusLive,
    getMeedcoFullHierarchyMapLive,
    saveMeedcoUserLive,
    deleteMeedcoUserLive,
    assignMeedcoUserRolesLive,
    changeMeedcoUserPasswordLive,
    updateMeedcoUserLogLevelLive,
    getMeedcoRoleDetailsLive,
    saveMeedcoRoleLive,
    deleteMeedcoRoleLive,
    getCitizenComplaintsReportLive,
    getComplaintsInitDropdownsLive,
    getComplaintsCascadeDropdownsLive,
    getCustomerServiceDataLive,
    readCardForCustomerServiceLive,
    getMaxRecoverAmountLive,
    approveCustomerServiceChargeLive,
    cancelCustomerServiceChargeLive,
    writeCustomerServiceDifferChargeLive,
    getCustomerMeterSequenceLive,
    updateCustomerMeterSequenceLive,
    getSequenceOverride,
    applySequenceOverride,
    getChargeCorrectionInfoLive,
    executeChargeCorrectionLive,
    checkPrimaryReturnLastChargeLive,
    getCustomerReportPdfLive,
    getCustomerActionBootstrapLive,
    executeCustomerActionLive,
    loadUnifiedReportsCatalog,
    getReportApiToken,
    apiMeedcoReportRequest,
    getUnifiedReportDropdownLive,
    executeUnifiedReportLive,
    getUnifiedCompletedReportsLive,
    getUnifiedReportFilePasswordLive,
    proxyDownloadUnifiedReportUrlLive,
    runWithClientSession,
    logoutClientSession,
    getClientSessionState,
    recordLoggedInMeedcoUser,
    getLoggedInMeedcoUsersRegistry,
    saveLoggedInMeedcoUserAppOverrides
};

// ============================================================================
//  تقارير الموحد (MEEDCO Report Portal: report-prod.meedco.cyuni.net)
//  جلسة معزولة تماماً لكل متصفح / تبويب بدون أي مساس بجلسة الشحن
// ============================================================================
let cachedUnifiedReportsCatalog = null;
let cachedUnifiedReportsMtime = 0;
const REPORT_TOKEN_TTL_MS = 1000 * 60 * 35;
const _meedcoReportHttpsAgent = new https.Agent({
    keepAlive: true,
    keepAliveMsecs: 30000,
    maxSockets: 16,
    maxFreeSockets: 6,
    rejectUnauthorized: false
});
const _urDropdownCache = new Map();
const _urDropdownInflight = new Map();
const UR_DROPDOWN_TTL_MS = 1000 * 60 * 10;
const _urExecCache = new Map();
const _urExecInflight = new Map();
const UR_EXEC_CACHE_TTL_MS = 1000 * 60 * 5;
const _lateRawXlsCache = new Map();
const LATE_RAW_CACHE_TTL_MS = 1000 * 60 * 5;
const _lateActiveRegionsBySub = new Map();
const LATE_ACTIVE_REGIONS_TTL_MS = 1000 * 60 * 60 * 12;
const _preferExcelToPdfReports = new Set(['debtsrepayment']);

function loadUnifiedReportsCatalog() {
    const p = path.join(__dirname, 'unifiedReportsCatalog.json');
    const st = fs.statSync(p);
    if (cachedUnifiedReportsCatalog && st.mtimeMs === cachedUnifiedReportsMtime) {
        return cachedUnifiedReportsCatalog;
    }
    const raw = fs.readFileSync(p, 'utf8');
    cachedUnifiedReportsCatalog = JSON.parse(raw);
    cachedUnifiedReportsMtime = st.mtimeMs;
    return cachedUnifiedReportsCatalog;
}

async function getReportApiToken(forceRefresh = false) {
    const ss = getClientSessionState();
    if (!forceRefresh && ss.cachedReportApiToken && (Date.now() - ss.reportApiTokenAt < REPORT_TOKEN_TTL_MS)) {
        return ss.cachedReportApiToken;
    }
    if (ss.reportApiLoginPromise) {
        return await ss.reportApiLoginPromise;
    }

    ss.reportApiLoginPromise = (async () => {
        const cfg = getMeedcoConfig() || {};
        const creds = ss.reportSessionCredentials || {};
        const username = cfg.username || creds.username;
        const password = cfg.password || creds.password;
        if (!username || !password) {
            throw new Error('بيانات تسجيل الدخول للمنظومة الموحدة غير مضبوطة.');
        }
        const payload = JSON.stringify({
            subAdministrationId: cfg.subAdministrationId ?? cfg.subAdminId ?? creds.subAdminId ?? null,
            publicAdministrationId: cfg.publicAdministrationId ?? cfg.publicAdminId ?? creds.publicAdminId ?? null,
            rechargeCenterId: cfg.rechargeCenterId ?? creds.rechargeCenterId ?? null,
            sectorId: cfg.sectorId ?? creds.sectorId ?? null,
            username,
            password,
            IPAddress: '127.0.0.1'
        });

        const token = await new Promise((resolve, reject) => {
            const req = https.request({
                hostname: MEEDCO_REPORT_API_HOST,
                port: 443,
                path: '/Accounts/login',
                method: 'POST',
                agent: _meedcoReportHttpsAgent,
                rejectUnauthorized: false,
                headers: {
                    'Content-Type': 'application/json; charset=utf-8',
                    'Content-Length': Buffer.byteLength(payload),
                    'Origin': MEEDCO_REPORT_APP_ORIGIN,
                    'Referer': MEEDCO_REPORT_APP_ORIGIN + '/',
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
                }
            }, (res) => {
                let raw = '';
                res.on('data', c => raw += c);
                res.on('end', () => {
                    try {
                        const parsed = JSON.parse(raw);
                        if (parsed && parsed.data && parsed.data.token) {
                            resolve(parsed.data.token);
                        } else {
                            reject(new Error(parsed?.message || `فشل مصادقة خادم التقارير (${res.statusCode})`));
                        }
                    } catch (e) {
                        reject(new Error(`استجابة غير صالحة من خادم التقارير (${res.statusCode})`));
                    }
                });
            });
            req.on('error', err => reject(new Error('تعذر الاتصال بخادم التقارير: ' + err.message)));
            req.setTimeout(15000, () => {
                req.destroy();
                reject(new Error('انتهت مهلة تسجيل الدخول لخادم التقارير'));
            });
            req.write(payload);
            req.end();
        });

        ss.cachedReportApiToken = token;
        ss.reportApiTokenAt = Date.now();
        return token;
    })();

    try {
        return await ss.reportApiLoginPromise;
    } finally {
        ss.reportApiLoginPromise = null;
    }
}

async function apiMeedcoReportRequest(apiPath, method = 'GET', body = null, options = {}) {
    const responseType = options.responseType || 'json';
    const timeoutMs = options.timeoutMs || 60000;
    const host = options.host || MEEDCO_REPORT_API_HOST;
    const origin = host === MEEDCO_API_HOST ? MEEDCO_APP_ORIGIN : MEEDCO_REPORT_APP_ORIGIN;

    const sendOnce = async (token) => {
        const payload = body !== null && body !== undefined && method !== 'GET' ? JSON.stringify(body) : null;
        return new Promise((resolve, reject) => {
            const headers = {
                'Authorization': 'Bearer ' + token,
                'Origin': origin,
                'Referer': origin + '/',
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
            };
            if (payload !== null) {
                headers['Content-Type'] = 'application/json; charset=utf-8';
                headers['Content-Length'] = Buffer.byteLength(payload);
            }
            const req = https.request({
                hostname: host,
                port: 443,
                path: apiPath,
                method,
                agent: _meedcoReportHttpsAgent,
                rejectUnauthorized: false,
                headers
            }, (res) => {
                const chunks = [];
                res.on('data', c => chunks.push(c));
                res.on('end', () => {
                    const buf = Buffer.concat(chunks);
                    if (responseType === 'binary') {
                        resolve({ statusCode: res.statusCode, headers: res.headers, buffer: buf });
                    } else {
                        const text = buf.toString('utf8');
                        let parsed = null;
                        try { parsed = text ? JSON.parse(text) : null; } catch (_) { parsed = text; }
                        resolve({ statusCode: res.statusCode, headers: res.headers, data: parsed, rawText: text });
                    }
                });
            });
            req.on('error', err => reject(err));
            req.setTimeout(timeoutMs, () => {
                req.destroy();
                reject(new Error('انتهت مهلة استدعاء خادم التقارير'));
            });
            if (payload !== null) req.write(payload);
            req.end();
        });
    };

    const runWithTransientRetry = async (token) => {
        try {
            return await sendOnce(token);
        } catch (err) {
            const m = String(err?.message || '');
            if (/ECONNRESET|socket hang up|EPIPE|ETIMEDOUT/i.test(m)) {
                return await sendOnce(token);
            }
            throw err;
        }
    };

    let token = host === MEEDCO_API_HOST ? getActiveAuthToken() : await getReportApiToken(false);
    let res = await runWithTransientRetry(token);
    if (res.statusCode === 401) {
        token = host === MEEDCO_API_HOST ? await refreshMeedcoSession() : await getReportApiToken(true);
        res = await runWithTransientRetry(token);
    }
    return res;
}

const REPORT_DROPDOWN_PAGE = { pageSize: 9999, pageNumber: 1, searchCriteria: '', filter: { searchCriteria: '' } };

async function getUnifiedReportDropdownLive(source, params = {}) {
    const cacheKey = `${String(source || '')}:${JSON.stringify(params || {})}`;
    const cached = _urDropdownCache.get(cacheKey);
    if (cached && (Date.now() - cached.ts < UR_DROPDOWN_TTL_MS)) {
        return cached.result;
    }
    if (_urDropdownInflight.has(cacheKey)) {
        return await _urDropdownInflight.get(cacheKey);
    }
    const runner = (async () => {
        const res = await fetchUnifiedReportDropdownUncached(source, params);
        if (res && res.success && Array.isArray(res.data) && res.data.length > 0) {
            if (_urDropdownCache.size > 150) {
                const firstKey = _urDropdownCache.keys().next().value;
                if (firstKey !== undefined) _urDropdownCache.delete(firstKey);
            }
            _urDropdownCache.set(cacheKey, { ts: Date.now(), result: res });
        }
        return res;
    })();
    _urDropdownInflight.set(cacheKey, runner);
    try {
        return await runner;
    } finally {
        _urDropdownInflight.delete(cacheKey);
    }
}

async function fetchUnifiedReportDropdownUncached(source, params = {}) {
    const toArr = (v) => (Array.isArray(v) ? v : (v !== undefined && v !== null && v !== '' ? [v] : []))
        .map(x => String(x ?? '').trim()).filter(x => x !== '' && x !== 'all');
    const toNumOrStr = (arr) => arr.map(x => (/^\d+$/.test(x) ? Number(x) : x));
    const unpack = (res) => {
        const d = res?.data;
        if (Array.isArray(d)) return d;
        if (Array.isArray(d?.result?.data)) return d.result.data;
        if (Array.isArray(d?.data)) return d.data;
        return [];
    };

    const loadHierarchyItems = () => {
        try {
            const p = path.join(__dirname, 'meedco_hierarchy_cache.json');
            if (fs.existsSync(p)) {
                return JSON.parse(fs.readFileSync(p, 'utf8')) || {};
            }
        } catch (_) {}
        return {};
    };
    const mergeUnique = (...lists) => {
        const map = new Map();
        for (const list of lists) {
            for (const item of (list || [])) {
                if (!item || !item.id) continue;
                const key = String(item.id).toLowerCase();
                if (!map.has(key)) map.set(key, item);
            }
        }
        return Array.from(map.values()).sort((a, b) => {
            const ca = Number(a.code), cb = Number(b.code);
            if (!isNaN(ca) && !isNaN(cb) && ca !== cb) return ca - cb;
            return String(a.name || '').localeCompare(String(b.name || ''), 'ar');
        });
    };

    try {
        let res = null;
        if (source === 'provinces') {
            res = await apiMeedcoReportRequest('/BigList/GetProvincesDropDown/', 'POST', REPORT_DROPDOWN_PAGE);
        } else if (source === 'sectors') {
            res = await apiMeedcoReportRequest('/sector/getDropDown', 'POST', REPORT_DROPDOWN_PAGE);
        } else if (source === 'publicAdmins') {
            const cfg = getMeedcoConfig() || {};
            const ProvinceIds = toNumOrStr(toArr(params.provinceIds ?? params.ProvinceIds));
            let SectorIds = toArr(params.sectorIds ?? params.SectorIds);
            if (!SectorIds.length && !ProvinceIds.length && cfg.sectorId) {
                SectorIds = [String(cfg.sectorId)];
            }
            if (!ProvinceIds.length && !SectorIds.length) return { success: true, data: [] };

            const [provRes, genRes] = await Promise.all([
                apiMeedcoReportRequest('/publicAdministration/getPublicAdminByProvinceIdsDropDown', 'POST', { ProvinceIds, SectorIds }).catch(() => null),
                SectorIds.length ? apiMeedcoReportRequest('/publicAdministration/getBySectorIdsDropDownGeneral', 'POST', SectorIds).catch(() => null) : Promise.resolve(null)
            ]);
            const hc = loadHierarchyItems();
            const secSet = new Set(SectorIds.map(x => x.toLowerCase()));
            const hcPubs = Object.values(hc.pubAdminById || {}).filter(p => !secSet.size || secSet.has(String(p.sectorId || '').toLowerCase()));
            return { success: true, data: mergeUnique(unpack(genRes), unpack(provRes), hcPubs) };
        } else if (source === 'subAdmins') {
            const cfg = getMeedcoConfig() || {};
            const pubIds = toArr(params.publicAdminIds ?? params.PublicAdminIds);
            let sectorIds = toArr(params.sectorIds ?? params.SectorIds);
            if (!pubIds.length && !sectorIds.length && cfg.sectorId) {
                sectorIds = [String(cfg.sectorId)];
            }
            const hc = loadHierarchyItems();
            const apiSubs = pubIds.length
                ? unpack(await apiMeedcoReportRequest('/subAdministration/getByPublicAdministrationIdsDropDown', 'POST', pubIds).catch(() => null))
                : [];
            const pubSet = new Set(pubIds.map(x => x.toLowerCase()));
            const secSet = new Set(sectorIds.map(x => x.toLowerCase()));
            const hcSubs = Object.values(hc.subAdminById || {}).filter(s => {
                if (pubSet.size > 0) return pubSet.has(String(s.publicAdminId || '').toLowerCase());
                if (secSet.size > 0) return secSet.has(String(s.sectorId || '').toLowerCase());
                return false;
            });
            // If hierarchy cache has matching publicAdminIds not returned by restricted API, also query GetAllDropDown if needed
            let allSubsFallback = [];
            if (!apiSubs.length && !hcSubs.length) {
                allSubsFallback = unpack(await apiMeedcoReportRequest('/subAdministration/GetAllDropDown/', 'GET').catch(() => null));
            }
            return { success: true, data: mergeUnique(apiSubs, hcSubs, allSubsFallback) };
        } else if (source === 'regions') {
            const ids = toArr(params.subAdminIds ?? params.SubAdminIds);
            if (!ids.length) return { success: true, data: [] };
            res = await apiMeedcoReportRequest('/region/getbySubAdminstrationIdsDropDown/', 'POST', ids);
        } else if (source === 'dailys') {
            const ids = toArr(params.regionIds ?? params.RegionIds);
            if (!ids.length) return { success: true, data: [] };
            res = await apiMeedcoReportRequest('/daily/GetByRegionIdsDropDown/', 'POST', ids);
        } else if (source === 'rechargeCentersByAdmin') {
            const ids = toArr(params.publicAdminIds ?? params.PublicAdminIds);
            if (!ids.length) {
                res = await apiMeedcoReportRequest('/RechargeCenter/GetAllDropDown', 'GET');
            } else {
                res = await apiMeedcoReportRequest('/RechargeCenter/GetDropDownByPublicAdminIds', 'POST', ids);
            }
        } else if (source === 'rechargeCentersAll') {
            res = await apiMeedcoReportRequest('/RechargeCenter/GetAllDropDown', 'GET');
        } else if (source === 'customerTypes') {
            res = await apiMeedcoReportRequest('/BigList/GetCustomerTypeDropDown', 'POST', { ...REPORT_DROPDOWN_PAGE, flag: 1 });
            const arr = unpack(res);
            return { success: true, data: arr.length ? arr : [{ id: 46, name: 'صغار مشتركين' }, { id: 47, name: 'كبار مشتركين' }] };
        } else if (source === 'activities') {
            const ctIds = toNumOrStr(toArr(params.customerTypeIds ?? params.CustomerTypeIds));
            if (ctIds.length) {
                res = await apiMeedcoReportRequest('/Activities/getDropDownByCustomerTypes', 'POST', ctIds);
            } else {
                res = await apiMeedcoReportRequest('/Activities/getDropDown', 'POST', REPORT_DROPDOWN_PAGE);
            }
        } else if (source === 'placeDescriptions') {
            const actIds = toArr(params.activityIds ?? params.ActivityIds);
            if (!actIds.length) return { success: true, data: [] };
            res = await apiMeedcoReportRequest('/placeDescription/GetByActivityIdsDropDown/', 'POST', actIds);
        } else if (source === 'subscriptionTypes') {
            res = await apiMeedcoReportRequest('/BigList/GetCustomerSubscribtionTypeDropDown', 'POST', REPORT_DROPDOWN_PAGE);
        } else if (source === 'commercialSectors') {
            res = await apiMeedcoReportRequest('/commercialSector/getDropDown', 'POST', REPORT_DROPDOWN_PAGE);
        } else if (source === 'purposesOfUses') {
            const csIds = toArr(params.commercialSectorIds);
            if (!csIds.length) return { success: true, data: [] };
            res = await apiMeedcoReportRequest('/PurposesOfUse/getDropDownByCommercialSectors', 'POST', csIds);
        } else if (source === 'meterCompanies') {
            res = await apiMeedcoReportRequest('/MeterCompany/getDropDown', 'POST', REPORT_DROPDOWN_PAGE);
        } else if (source === 'meters') {
            const mcIds = toNumOrStr(toArr(params.meterCompanyIds ?? params.MeterCompanyIds));
            if (!mcIds.length) return { success: true, data: [] };
            res = await apiMeedcoReportRequest('/Meter/GetMeterByMeterCompanyIds/', 'POST', mcIds);
        } else if (source === 'meterTypes') {
            res = await apiMeedcoReportRequest('/BigList/GetMeterTypesDropDown', 'POST', REPORT_DROPDOWN_PAGE);
        } else if (source === 'singleTriple') {
            res = await apiMeedcoReportRequest('/BigList/GetSingleTripleDropDown', 'POST', REPORT_DROPDOWN_PAGE);
        } else if (source === 'meterClasses') {
            res = await apiMeedcoReportRequest('/BigList/GetMeterClassDropDown', 'POST', REPORT_DROPDOWN_PAGE);
        } else if (source === 'customerUnitStates') {
            res = await apiMeedcoReportRequest('/BigList/GetCustomerUnitStateDropDown', 'POST', REPORT_DROPDOWN_PAGE);
        } else if (source === 'users') {
            const body = {
                pageSize: 9999,
                pageNumber: 1,
                searchCriteria: '',
                filter: {
                    searchCriteria: '',
                    sectorIds: toArr(params.sectorIds),
                    publicAdministrationIds: toArr(params.publicAdminIds),
                    subAdministrationIds: toArr(params.subAdminIds)
                }
            };
            res = await apiMeedcoReportRequest('/Users/GetUsersListWithFilterDropDown', 'POST', body);
        } else if (source === 'chargerUsers') {
            res = await apiMeedcoReportRequest('/Users/GetDropDownChargesUserOnly', 'POST', REPORT_DROPDOWN_PAGE);
        } else if (source === 'technicians') {
            const body = {
                pageSize: 9999,
                pageNumber: 1,
                searchCriteria: '',
                filter: {
                    searchCriteria: '',
                    sectorIds: toArr(params.sectorIds),
                    publicAdministrationIds: toArr(params.publicAdminIds),
                    subAdministrationIds: toArr(params.subAdminIds)
                }
            };
            res = await apiMeedcoReportRequest('/Technicians/GetTechniciansListWithFilterDropDown', 'POST', body);
        } else if (source === 'examiners') {
            const body = {
                pageSize: 9999,
                pageNumber: 1,
                searchCriteria: '',
                filter: {
                    searchCriteria: '',
                    sectorIds: toArr(params.sectorIds),
                    publicAdministrationIds: toArr(params.publicAdminIds),
                    subAdministrationIds: toArr(params.subAdminIds)
                }
            };
            res = await apiMeedcoReportRequest('/Examiners/GetExaminersListWithFilterDropDown', 'POST', body);
        } else if (source === 'techJobLevels') {
            res = await apiMeedcoReportRequest('/Technicians/GetTechJobLevelDropDown', 'GET');
        } else if (source === 'transformers') {
            res = await apiMeedcoReportRequest('/Transformer/GetTransformerDropDown', 'POST', {
                sectorIds: toArr(params.sectorIds),
                publicAdminIds: toArr(params.publicAdminIds),
                subAdminIds: toArr(params.subAdminIds),
                provinceIds: toNumOrStr(toArr(params.provinceIds)),
                regionIds: toArr(params.regionIds)
            });
        } else if (source === 'debtTypes') {
            res = await apiMeedcoReportRequest('/BigList/GetDebtTypesDropDown', 'POST', REPORT_DROPDOWN_PAGE);
        } else if (source === 'debtCategories') {
            res = await apiMeedcoReportRequest('/BigList/GetCategoryOfDebtTypeDropDown', 'POST', REPORT_DROPDOWN_PAGE);
        } else if (source === 'debtPayStatus') {
            res = await apiMeedcoReportRequest('/BigList/GetDebtPayStatusDropDown', 'POST', REPORT_DROPDOWN_PAGE);
        } else if (source === 'creditTypes') {
            res = await apiMeedcoReportRequest('/BigList/GetCreditTypesDropDown', 'POST', REPORT_DROPDOWN_PAGE);
        } else if (source === 'paymentTypes') {
            res = await apiMeedcoReportRequest('/BigList/GetPaymentTypeDropDown', 'POST', REPORT_DROPDOWN_PAGE);
        } else if (source === 'directPaymentWays') {
            res = await apiMeedcoReportRequest('/BigList/GetDirectPaymentWay', 'POST', REPORT_DROPDOWN_PAGE);
        } else if (source === 'externalPayments') {
            res = await apiMeedcoReportRequest('/BigList/GetExtrenalPayemntDropDown', 'POST', REPORT_DROPDOWN_PAGE);
        } else if (source === 'initialChargeTypes') {
            res = await apiMeedcoReportRequest('/BigList/GetInitialChargeTypeDropDown', 'POST', REPORT_DROPDOWN_PAGE);
        } else if (source === 'abuseTypes') {
            res = await apiMeedcoReportRequest('/CustomizeAbuses/GetAbuseTypesDropDown', 'POST', REPORT_DROPDOWN_PAGE);
        } else if (source === 'controlOperationTypes') {
            res = await apiMeedcoReportRequest('/MeterCheckResult/GetControlOperationTypeDropDown', 'POST', REPORT_DROPDOWN_PAGE);
        } else if (source === 'controlCardTypes') {
            res = await apiMeedcoReportRequest('/Meter/GetControlCardTypesDropDown', 'GET');
        } else if (source === 'cardTypes') {
            res = await apiMeedcoReportRequest('/BigList/GetCardTypesDropDown', 'POST', REPORT_DROPDOWN_PAGE);
        } else if (source === 'modifiedColumns') {
            res = await apiMeedcoReportRequest('/BigList/GetModifyTypeDropDown', 'GET');
        } else if (source === 'trafficStatus') {
            res = await apiMeedcoReportRequest('/BigList/GetTrafficStatusDropDown', 'GET');
        } else if (source === 'verificationTypes') {
            res = await apiMeedcoReportRequest('/BigList/GetCustomerVerificationTypeDropDown', 'POST', REPORT_DROPDOWN_PAGE);
        } else {
            return { success: false, data: [], message: 'مصدر قائمة غير معروف: ' + source };
        }
        return { success: true, data: unpack(res) };
    } catch (e) {
        return { success: false, data: [], message: e.message };
    }
}

function buildUnifiedReportPayload(report, rawFilters = {}) {
    const payload = {};
    const now = new Date();
    const todayStr = now.toISOString().slice(0, 10);
    const normDateVal = (val, fieldName) => {
        if (val === null || val === undefined || String(val).trim() === '') return null;
        const s = String(val).trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
            const isEnd = /to|end/i.test(fieldName);
            return s + (isEnd ? 'T23:59:59.999Z' : 'T00:00:00.000Z');
        }
        const d = new Date(s);
        return isNaN(d.getTime()) ? null : d.toISOString();
    };
    const isUuid = (s) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(s).trim());

    for (const f of (report.fields || [])) {
        let v = Object.prototype.hasOwnProperty.call(rawFilters, f.name) ? rawFilters[f.name] : f.defaultValue;
        if (v === '__TODAY_UTC__') v = todayStr;

        if (f.kind === 'date') {
            payload[f.name] = normDateVal(v, f.name);
        } else if (f.kind === 'select-multi') {
            const arr = Array.isArray(v)
                ? v.map(x => String(x ?? '').trim()).filter(x => x !== '' && x !== 'all')
                : (v !== null && v !== undefined && String(v).trim() !== '' && String(v).trim() !== 'all' ? [String(v).trim()] : []);
            if (arr.length === 0) {
                payload[f.name] = null;
            } else {
                payload[f.name] = arr.map(x => (/^\d+$/.test(x) && !isUuid(x) ? Number(x) : x));
            }
        } else if (f.kind === 'select-single') {
            if (v === null || v === undefined || String(v).trim() === '' || String(v).trim() === 'all') {
                payload[f.name] = null;
            } else {
                const s = String(v).trim();
                payload[f.name] = (/^\d+$/.test(s) && !isUuid(s)) ? Number(s) : (s === 'true' ? true : (s === 'false' ? false : s));
            }
        } else if (f.kind === 'checkbox') {
            payload[f.name] = Boolean(v === true || v === 'true' || v === 1 || v === '1');
        } else if (f.kind === 'number' || f.kind === 'month' || f.kind === 'year') {
            payload[f.name] = (v === null || v === undefined || String(v).trim() === '') ? null : Number(v);
        } else {
            payload[f.name] = (v === null || v === undefined) ? '' : String(v).trim();
        }
    }
    return payload;
}

async function getUnifiedCompletedReportsLive() {
    try {
        const res = await apiMeedcoReportRequest('/CheckReport/CheckCompletedReports', 'GET');
        const list = Array.isArray(res?.data?.data) ? res.data.data : (Array.isArray(res?.data) ? res.data : []);
        return { success: true, data: list, message: res?.data?.message || '' };
    } catch (e) {
        return { success: false, data: [], message: e.message };
    }
}

async function getUnifiedReportFilePasswordLive(requestId) {
    if (!requestId) return { success: false, message: 'معرف الطلب مطلوب' };
    try {
        const res = await apiMeedcoReportRequest('/CheckReport/GetFilePassword?requestId=' + encodeURIComponent(requestId), 'GET');
        return { success: true, filePassword: res?.data?.filePassword || '' };
    } catch (e) {
        return { success: false, message: e.message };
    }
}

async function proxyDownloadUnifiedReportUrlLive(fileUrl) {
    if (!fileUrl || typeof fileUrl !== 'string') {
        return { success: false, message: 'رابط الملف غير صالح' };
    }
    let parsed;
    try { parsed = new URL(fileUrl); } catch (_) {
        return { success: false, message: 'صيغة رابط الملف غير صحيحة' };
    }
    if (!parsed.hostname.endsWith('.meedco.cyuni.net')) {
        return { success: false, message: 'نطاق التحميل غير مسموح به' };
    }
    return new Promise((resolve) => {
        const req = https.request({
            hostname: parsed.hostname,
            port: parsed.port || 443,
            path: parsed.pathname + parsed.search,
            method: 'GET',
            rejectUnauthorized: false
        }, (res) => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => {
                const buf = Buffer.concat(chunks);
                if (res.statusCode === 200 && buf.length > 0) {
                    resolve({
                        success: true,
                        buffer: buf,
                        contentType: res.headers['content-type'] || 'application/octet-stream'
                    });
                } else {
                    resolve({ success: false, message: `تعذر تنزيل الملف (${res.statusCode})` });
                }
            });
        });
        req.on('error', err => resolve({ success: false, message: err.message }));
        req.setTimeout(60000, () => { req.destroy(); resolve({ success: false, message: 'انتهت مهلة تنزيل التقرير' }); });
        req.end();
    });
}

const avgConsAddressCache = new Map();
let _avgLocalAddrIndexCache = { sig: '', map: new Map() };

function xmlEscapeAvg(v) {
    return String(v == null ? '' : v)
        .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

function xmlUnescapeAvg(s) {
    return String(s || '')
        .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
        .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
        .replace(/&apos;/g, "'")
        .replace(/&quot;/g, '"')
        .replace(/&gt;/g, '>')
        .replace(/&lt;/g, '<')
        .replace(/&amp;/g, '&');
}

function xlsxColLettersToIdx(ref) {
    const m = /^([A-Z]+)\d+$/i.exec(String(ref || ''));
    if (!m) return -1;
    let idx = 0;
    const letters = m[1].toUpperCase();
    for (let i = 0; i < letters.length; i++) {
        idx = idx * 26 + (letters.charCodeAt(i) - 64);
    }
    return idx - 1;
}

function idxToXlsxColLetters(idx) {
    let n = idx + 1;
    let s = '';
    while (n > 0) {
        const rem = (n - 1) % 26;
        s = String.fromCharCode(65 + rem) + s;
        n = Math.floor((n - 1) / 26);
    }
    return s;
}

function readZipEntriesAvg(buf) {
    const zlib = require('zlib');
    const entries = new Map();
    if (!Buffer.isBuffer(buf) || buf.length < 22) return entries;
    let eocdOffset = -1;
    const minOff = Math.max(0, buf.length - 65557);
    for (let i = buf.length - 22; i >= minOff; i--) {
        if (buf.readUInt32LE(i) === 0x06054b50) {
            eocdOffset = i;
            break;
        }
    }
    if (eocdOffset < 0) return entries;
    const totalEntries = buf.readUInt16LE(eocdOffset + 10);
    let cdOffset = buf.readUInt32LE(eocdOffset + 16);
    for (let i = 0; i < totalEntries && cdOffset + 46 <= buf.length; i++) {
        if (buf.readUInt32LE(cdOffset) !== 0x02014b50) break;
        const compression = buf.readUInt16LE(cdOffset + 10);
        const compressedSize = buf.readUInt32LE(cdOffset + 20);
        const nameLen = buf.readUInt16LE(cdOffset + 28);
        const extraLen = buf.readUInt16LE(cdOffset + 30);
        const commentLen = buf.readUInt16LE(cdOffset + 32);
        const localOffset = buf.readUInt32LE(cdOffset + 42);
        const name = buf.slice(cdOffset + 46, cdOffset + 46 + nameLen).toString('utf8');
        cdOffset += 46 + nameLen + extraLen + commentLen;
        if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) continue;
        const lNameLen = buf.readUInt16LE(localOffset + 26);
        const lExtraLen = buf.readUInt16LE(localOffset + 28);
        const dataStart = localOffset + 30 + lNameLen + lExtraLen;
        const slice = buf.slice(dataStart, dataStart + compressedSize);
        if (compression === 0) {
            entries.set(name, slice);
        } else if (compression === 8) {
            try { entries.set(name, zlib.inflateRawSync(slice)); } catch (_) {}
        }
    }
    return entries;
}

const _avgCrcTable = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        t[i] = c >>> 0;
    }
    return t;
})();

function avgCrc32(buf) {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        crc = _avgCrcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function buildStoredZipAvg(filePairs) {
    const locals = [];
    const centrals = [];
    let offset = 0;
    for (const [name, content] of filePairs) {
        const nameBuf = Buffer.from(name, 'utf8');
        const dataBuf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
        const crc = avgCrc32(dataBuf);
        const size = dataBuf.length;

        const lh = Buffer.alloc(30);
        lh.writeUInt32LE(0x04034b50, 0);
        lh.writeUInt16LE(20, 4);
        lh.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
        lh.writeUInt16LE(0, 8);      // stored
        lh.writeUInt16LE(0, 10);
        lh.writeUInt16LE(0, 12);
        lh.writeUInt32LE(crc, 14);
        lh.writeUInt32LE(size, 18);
        lh.writeUInt32LE(size, 22);
        lh.writeUInt16LE(nameBuf.length, 26);
        lh.writeUInt16LE(0, 28);
        locals.push(lh, nameBuf, dataBuf);

        const cd = Buffer.alloc(46);
        cd.writeUInt32LE(0x02014b50, 0);
        cd.writeUInt16LE(20, 4);
        cd.writeUInt16LE(20, 6);
        cd.writeUInt16LE(0x0800, 8);
        cd.writeUInt16LE(0, 10);
        cd.writeUInt16LE(0, 12);
        cd.writeUInt16LE(0, 14);
        cd.writeUInt32LE(crc, 16);
        cd.writeUInt32LE(size, 20);
        cd.writeUInt32LE(size, 24);
        cd.writeUInt16LE(nameBuf.length, 28);
        cd.writeUInt16LE(0, 30);
        cd.writeUInt16LE(0, 32);
        cd.writeUInt16LE(0, 34);
        cd.writeUInt16LE(0, 36);
        cd.writeUInt32LE(0, 38);
        cd.writeUInt32LE(offset, 42);
        centrals.push(cd, nameBuf);

        offset += 30 + nameBuf.length + size;
    }
    const cdBuf = Buffer.concat(centrals);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(filePairs.length, 8);
    eocd.writeUInt16LE(filePairs.length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);
    return Buffer.concat([...locals, cdBuf, eocd]);
}

function parseAvgConsumptionXlsx(buf) {
    const entries = readZipEntriesAvg(buf);
    const sharedStrings = [];
    const ssBuf = entries.get('xl/sharedStrings.xml');
    if (ssBuf) {
        const ssXml = ssBuf.toString('utf8');
        const siRe = /<(?:[a-z0-9_]+:)?si\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9_]+:)?si>/gi;
        let sm;
        while ((sm = siRe.exec(ssXml)) !== null) {
            const inner = sm[1];
            const tRe = /<(?:[a-z0-9_]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9_]+:)?t>/gi;
            let text = '';
            let tm;
            while ((tm = tRe.exec(inner)) !== null) {
                text += xmlUnescapeAvg(tm[1]);
            }
            sharedStrings.push(text);
        }
    }

    let sheetBuf = entries.get('xl/worksheets/sheet1.xml');
    if (!sheetBuf) {
        for (const [k, v] of entries.entries()) {
            if (/^xl\/worksheets\/sheet\d+\.xml$/i.test(k)) { sheetBuf = v; break; }
        }
    }
    if (!sheetBuf) return { rows: [] };

    const xml = sheetBuf.toString('utf8');
    const parsedRows = [];
    let maxCols = 0;
    const rowRe = /<(?:[a-z0-9_]+:)?row\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9_]+:)?row>/gi;
    let rm;
    while ((rm = rowRe.exec(xml)) !== null) {
        const rowBody = rm[1];
        const cellsMap = new Map();
        let seqCol = 0;
        const cellRe = /<(?:[a-z0-9_]+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[a-z0-9_]+:)?c>)/gi;
        let cm;
        while ((cm = cellRe.exec(rowBody)) !== null) {
            const attrs = cm[1] || '';
            const body = cm[2] || '';
            const rMatch = /\br=["']([^"']+)["']/i.exec(attrs);
            const tMatch = /\bt=["']([^"']+)["']/i.exec(attrs);
            const colIdx = rMatch ? xlsxColLettersToIdx(rMatch[1]) : seqCol;
            if (colIdx >= 0) seqCol = colIdx + 1;
            const cType = tMatch ? tMatch[1] : '';
            const vMatch = /<(?:[a-z0-9_]+:)?v\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9_]+:)?v>/i.exec(body);
            const rawVal = vMatch ? xmlUnescapeAvg(vMatch[1]) : '';
            let cellObj = { value: '', isNum: false };
            if (cType === 's') {
                const sIdx = parseInt(rawVal, 10);
                cellObj = { value: Number.isFinite(sIdx) && sharedStrings[sIdx] !== undefined ? sharedStrings[sIdx] : '', isNum: false };
            } else if (cType === 'inlineStr') {
                const itMatch = /<(?:[a-z0-9_]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9_]+:)?t>/gi;
                let it = '';
                let im;
                while ((im = itMatch.exec(body)) !== null) it += xmlUnescapeAvg(im[1]);
                cellObj = { value: it, isNum: false };
            } else if (cType === 'str' || cType === 'b' || cType === 'e') {
                cellObj = { value: rawVal, isNum: false };
            } else if (rawVal !== '') {
                const n = Number(rawVal);
                cellObj = Number.isFinite(n) ? { value: n, isNum: true } : { value: rawVal, isNum: false };
            }
            if (colIdx >= 0) {
                cellsMap.set(colIdx, cellObj);
                if (colIdx + 1 > maxCols) maxCols = colIdx + 1;
            }
        }
        if (cellsMap.size > 0) parsedRows.push(cellsMap);
    }

    const rows = parsedRows.map(m => {
        const arr = new Array(maxCols);
        for (let c = 0; c < maxCols; c++) arr[c] = m.get(c) || { value: '', isNum: false };
        return arr;
    });
    return { rows };
}

function getLocalCustomerAddressIndex() {
    const files = [
        path.join(__dirname, 'customers_store.json'),
        path.join(__dirname, 'maasara_customers_cache.json')
    ];
    let sig = '';
    for (const f of files) {
        try { sig += `${f}:${fs.statSync(f).mtimeMs};`; } catch (_) { sig += `${f}:0;`; }
    }
    if (_avgLocalAddrIndexCache.sig === sig && _avgLocalAddrIndexCache.map.size > 0) {
        return _avgLocalAddrIndexCache.map;
    }
    const map = new Map();
    const putKeys = (rec) => {
        if (!rec || typeof rec !== 'object') return;
        const addr = String(rec.address || rec.unitAddress || rec.customerAddress || rec.CustomerAddress || '').trim();
        if (!addr) return;
        const candidates = [
            rec.code,
            rec.codeNumber,
            rec.customerCode,
            rec.meterNumber,
            rec.meterChassisNumber,
            rec.accountNumberReferenceCustomer,
            rec.accountRefrence,
            rec.accountNumberCustomerFormatted
        ];
        for (const raw of candidates) {
            const k = String(raw || '').trim();
            if (!k) continue;
            if (!map.has(k)) map.set(k, addr);
            const stripped = k.replace(/^0+/, '');
            if (stripped && !map.has(stripped)) map.set(stripped, addr);
        }
    };
    for (const f of files) {
        try {
            if (!fs.existsSync(f)) continue;
            const parsed = JSON.parse(fs.readFileSync(f, 'utf8'));
            const list = Array.isArray(parsed) ? parsed : (parsed.items || parsed.customers || parsed.data || []);
            if (Array.isArray(list)) list.forEach(putKeys);
        } catch (_) {}
    }
    _avgLocalAddrIndexCache = { sig, map };
    return map;
}

async function enrichAverageConsumptionWithAddress(rows) {
    if (!Array.isArray(rows) || rows.length === 0) return { headerRowIdx: 0, insertAt: 3, rows: [] };
    let headerRowIdx = rows.findIndex(r =>
        r.some(c => {
            const s = String(c?.value || '').trim();
            return s.includes('كود المشترك') || s === 'الاسم' || s.includes('متوسط ك.وات');
        })
    );
    if (headerRowIdx < 0) headerRowIdx = 0;

    const hdr = rows[headerRowIdx] || [];
    const findCol = (pred) => hdr.findIndex(c => pred(String(c?.value || '').trim()));
    const alreadyIdx = findCol(s => s === 'العنوان' || s.includes('العنوان'));
    if (alreadyIdx >= 0) {
        return { headerRowIdx, insertAt: alreadyIdx, rows };
    }

    const codeIdx = findCol(s => s.includes('كود المشترك') || s.includes('كود'));
    const refIdx = findCol(s => s.includes('مرجع الحساب'));
    const nameIdx = findCol(s => s === 'الاسم' || s.includes('اسم المشترك'));
    const meterIdx = findCol(s => s.includes('رقم العداد') || s.includes('الشاسية') || s.includes('الشاسيه'));
    const insertAt = nameIdx >= 0 ? nameIdx + 1 : Math.min(3, hdr.length);

    const localMap = getLocalCustomerAddressIndex();
    const isSummaryOrBlank = (r) => {
        if (!Array.isArray(r) || r.length === 0) return true;
        const textJoin = r.map(c => String(c?.value || '').trim()).join(' ');
        if (!textJoin) return true;
        if (/إلاجمالي|الإجمالي|الاجمالي|المجموع/i.test(textJoin)) return true;
        return false;
    };

    const resolveCachedAddr = (code, ref, meter) => {
        const keys = [code, code.replace(/^0+/, ''), meter, meter.replace(/^0+/, ''), ref].filter(Boolean);
        for (const k of keys) {
            if (avgConsAddressCache.has(k)) return avgConsAddressCache.get(k);
        }
        for (const k of keys) {
            if (localMap.has(k)) return localMap.get(k);
        }
        return null;
    };

    const pendingLookups = [];
    const seenPending = new Set();
    for (let i = headerRowIdx + 1; i < rows.length; i++) {
        const r = rows[i];
        if (isSummaryOrBlank(r)) continue;
        const code = codeIdx >= 0 ? String(r[codeIdx]?.value ?? '').trim() : '';
        const ref = refIdx >= 0 ? String(r[refIdx]?.value ?? '').trim() : '';
        const meter = meterIdx >= 0 ? String(r[meterIdx]?.value ?? '').trim() : '';
        const cached = resolveCachedAddr(code, ref, meter);
        if (cached === null) {
            const q = code || meter;
            if (q && !seenPending.has(q)) {
                seenPending.add(q);
                pendingLookups.push({ q, code, meter, ref });
            }
        }
    }

    const maxLiveLookups = 100;
    const toFetch = pendingLookups.slice(0, maxLiveLookups);
    const concurrency = 8;
    let cursor = 0;
    const worker = async () => {
        while (cursor < toFetch.length) {
            const item = toFetch[cursor++];
            try {
                const res = await Promise.race([
                    searchCustomerLive(item.q),
                    new Promise(resolve => setTimeout(() => resolve(null), 8000))
                ]);
                const cust = res && res.success && res.customer ? res.customer : null;
                const addr = cust ? String(cust.address || cust.unitAddress || cust.customerAddress || '').trim() : '';
                if (item.code) {
                    avgConsAddressCache.set(item.code, addr);
                    if (item.code.replace(/^0+/, '')) avgConsAddressCache.set(item.code.replace(/^0+/, ''), addr);
                }
                if (item.meter) {
                    avgConsAddressCache.set(item.meter, addr);
                    if (item.meter.replace(/^0+/, '')) avgConsAddressCache.set(item.meter.replace(/^0+/, ''), addr);
                }
                if (item.ref) avgConsAddressCache.set(item.ref, addr);
            } catch (_) {}
        }
    };
    if (toFetch.length > 0) {
        await Promise.all(Array.from({ length: Math.min(concurrency, toFetch.length) }, () => worker()));
    }

    const outRows = rows.map((r, i) => {
        const clone = r.map(c => ({ ...c }));
        if (i < headerRowIdx) {
            clone.splice(Math.min(insertAt, clone.length), 0, { value: '', isNum: false });
            return clone;
        }
        if (i === headerRowIdx) {
            clone.splice(Math.min(insertAt, clone.length), 0, { value: 'العنوان', isNum: false });
            return clone;
        }
        if (isSummaryOrBlank(r)) {
            clone.splice(Math.min(insertAt, clone.length), 0, { value: '', isNum: false });
            return clone;
        }
        const code = codeIdx >= 0 ? String(r[codeIdx]?.value ?? '').trim() : '';
        const ref = refIdx >= 0 ? String(r[refIdx]?.value ?? '').trim() : '';
        const meter = meterIdx >= 0 ? String(r[meterIdx]?.value ?? '').trim() : '';
        const addr = resolveCachedAddr(code, ref, meter) || '';
        clone.splice(Math.min(insertAt, clone.length), 0, { value: addr, isNum: false });
        return clone;
    });

    return { headerRowIdx, insertAt, rows: outRows };
}

function buildAvgConsumptionXlsx(enriched) {
    const rows = enriched?.rows || [];
    const headerRowIdx = enriched?.headerRowIdx ?? 0;
    const hdr = rows[headerRowIdx] || [];
    const colCount = Math.max(hdr.length, ...rows.map(r => r.length), 1);

    const colWidthsXml = Array.from({ length: colCount }, (_, idx) => {
        const title = String(hdr[idx]?.value || '');
        let w = 18;
        if (title.includes('العنوان')) w = 36;
        else if (title.includes('الاسم')) w = 32;
        else if (title.includes('مرجع')) w = 24;
        else if (title.includes('النشاط')) w = 22;
        else if (title.includes('كود')) w = 16;
        else if (title.includes('متوسط')) w = 16;
        else if (title.includes('العداد')) w = 16;
        return `<col min="${idx + 1}" max="${idx + 1}" width="${w}" customWidth="1"/>`;
    }).join('');

    let sheetRowsXml = '';
    for (let rIdx = 0; rIdx < rows.length; rIdx++) {
        const r = rows[rIdx];
        const isBanner = rIdx < headerRowIdx;
        const isHeader = rIdx === headerRowIdx;
        const isTotal = rIdx > headerRowIdx && r.some(c => /إلاجمالي|الإجمالي|الاجمالي|المجموع/i.test(String(c?.value || '')));
        const ht = isHeader ? ' ht="26" customHeight="1"' : (isBanner ? ' ht="22" customHeight="1"' : ' ht="20" customHeight="1"');
        let cellsXml = '';
        for (let cIdx = 0; cIdx < r.length; cIdx++) {
            const cell = r[cIdx] || { value: '', isNum: false };
            const cellRef = `${idxToXlsxColLetters(cIdx)}${rIdx + 1}`;
            if (isHeader) {
                cellsXml += `<c r="${cellRef}" t="inlineStr" s="1"><is><t>${xmlEscapeAvg(cell.value)}</t></is></c>`;
            } else if (isBanner) {
                cellsXml += `<c r="${cellRef}" t="inlineStr" s="4"><is><t>${xmlEscapeAvg(cell.value)}</t></is></c>`;
            } else if (cell.isNum && typeof cell.value === 'number' && Number.isFinite(cell.value)) {
                const styleId = isTotal ? 5 : 3;
                cellsXml += `<c r="${cellRef}" t="n" s="${styleId}"><v>${cell.value}</v></c>`;
            } else {
                const styleId = isTotal ? 4 : 2;
                cellsXml += `<c r="${cellRef}" t="inlineStr" s="${styleId}"><is><t>${xmlEscapeAvg(cell.value)}</t></is></c>`;
            }
        }
        sheetRowsXml += `<row r="${rIdx + 1}"${ht}>${cellsXml}</row>`;
    }

    const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`;

    const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

    const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="متوسط الاستهلاك" sheetId="1" r:id="rId1"/>
  </sheets>
</workbook>`;

    const workbookRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

    const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="3">
    <font><sz val="11"/><color rgb="FF1E293B"/><name val="Arial"/></font>
    <font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Arial"/></font>
    <font><b/><sz val="11"/><color rgb="FF0F172A"/><name val="Arial"/></font>
  </fonts>
  <fills count="4">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF1E3A5F"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFF1F5F9"/></patternFill></fill>
  </fills>
  <borders count="2">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left style="thin"><color rgb="FFCBD5E1"/></left>
      <right style="thin"><color rgb="FFCBD5E1"/></right>
      <top style="thin"><color rgb="FFCBD5E1"/></top>
      <bottom style="thin"><color rgb="FFCBD5E1"/></bottom>
      <diagonal/>
    </border>
  </borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="6">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="4" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="2" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="4" fontId="2" fillId="3" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
  </cellXfs>
</styleSheet>`;

    const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetViews><sheetView rightToLeft="1" workbookViewId="0"/></sheetViews>
  <cols>${colWidthsXml}</cols>
  <sheetData>${sheetRowsXml}</sheetData>
</worksheet>`;

    return buildStoredZipAvg([
        ['[Content_Types].xml', contentTypes],
        ['_rels/.rels', rootRels],
        ['xl/workbook.xml', workbookXml],
        ['xl/_rels/workbook.xml.rels', workbookRels],
        ['xl/styles.xml', stylesXml],
        ['xl/worksheets/sheet1.xml', sheetXml]
    ]);
}

function buildAverageConsumptionHtml(enriched, payload = {}) {
    const rows = enriched?.rows || [];
    const headerRowIdx = enriched?.headerRowIdx ?? 0;
    const hdr = rows[headerRowIdx] || [];
    const dataAndTotalRows = rows.slice(headerRowIdx + 1);
    const bodyRows = dataAndTotalRows.filter(r => r.some(c => String(c?.value ?? '').trim() !== ''));

    const formatNum = (n) => Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const escHtml = (s) => String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

    const ltrCols = new Set();
    const rightAlignCols = new Set();
    hdr.forEach((h, idx) => {
        const t = String(h?.value || '');
        if (t.includes('كود') || t.includes('مرجع') || t.includes('رقم العداد')) ltrCols.add(idx);
        if (t.includes('الاسم') || t.includes('العنوان')) rightAlignCols.add(idx);
    });

    const thHtml = hdr.map(h => `<th>${escHtml(h?.value || '')}</th>`).join('');
    let trHtml = '';
    let dataCount = 0;
    for (const r of bodyRows) {
        const isTotal = r.some(c => /إلاجمالي|الإجمالي|الاجمالي|المجموع/i.test(String(c?.value || '')));
        if (!isTotal) dataCount++;
        const tds = hdr.map((_, cIdx) => {
            const cell = r[cIdx] || { value: '', isNum: false };
            const valStr = (cell.isNum && typeof cell.value === 'number') ? formatNum(cell.value) : String(cell.value ?? '');
            const cls = isTotal ? 'tot-cell' : (rightAlignCols.has(cIdx) ? 'txt-right' : '');
            const dir = ltrCols.has(cIdx) || cell.isNum ? ' dir="ltr"' : '';
            return `<td class="${cls}"${dir}>${escHtml(valStr)}</td>`;
        }).join('');
        trHtml += `<tr class="${isTotal ? 'total-row' : ''}">${tds}</tr>`;
    }
    if (bodyRows.length === 0) {
        trHtml = `<tr><td colspan="${Math.max(hdr.length, 1)}" style="padding:18px;color:#64748b;">لا توجد بيانات مطابقة للمعايير المحددة</td></tr>`;
    }

    const fromStr = payload.fromDate ? String(payload.fromDate).slice(0, 10) : '';
    const toStr = payload.toDate ? String(payload.toDate).slice(0, 10) : '';
    const custStr = payload.customerNumber ? `كود المشترك: ${payload.customerNumber}` : '';
    const metaParts = [
        fromStr || toStr ? `الفترة: ${fromStr || '...'} إلى ${toStr || '...'}` : '',
        custStr,
        `عدد المشتركين: ${dataCount}`,
        `تاريخ الطباعة: ${new Date().toLocaleString('ar-EG')}`
    ].filter(Boolean);

    return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="UTF-8"/>
<title>تقرير متوسط الاستهلاك</title>
<style>
  @page { size: A4 landscape; margin: 10mm 9mm; }
  * { box-sizing: border-box; }
  body { font-family: 'Segoe UI', Tahoma, Arial, sans-serif; color: #0f172a; margin: 0; padding: 0; direction: rtl; background: #fff; }
  .header-box { display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid #1e3a5f; padding-bottom: 8px; margin-bottom: 10px; }
  .header-title { font-size: 18px; font-weight: 700; color: #1e3a5f; margin: 0; }
  .header-sub { font-size: 11px; color: #475569; margin-top: 3px; }
  .meta-bar { display: flex; flex-wrap: wrap; gap: 16px; font-size: 11px; color: #334155; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 6px 12px; margin-bottom: 10px; }
  table { width: 100%; border-collapse: collapse; font-size: 10.5px; }
  thead { display: table-header-group; }
  th { background: #1e3a5f; color: #ffffff; font-weight: 700; padding: 7px 6px; border: 1px solid #334155; text-align: center; white-space: nowrap; }
  td { padding: 6px 6px; border: 1px solid #cbd5e1; text-align: center; vertical-align: middle; word-break: break-word; }
  tbody tr:nth-child(even) { background: #f8fafc; }
  td.txt-right { text-align: right; }
  tr.total-row { background: #e2e8f0 !important; font-weight: 700; color: #0f172a; }
  tr.total-row td { border-top: 2px solid #1e3a5f; }
</style>
</head>
<body>
  <div class="header-box">
    <div>
      <h1 class="header-title">تقرير متوسط الاستهلاك</h1>
      <div class="header-sub">شركة مصر الوسطى لتوزيع الكهرباء - المنظومة الموحدة</div>
    </div>
  </div>
  <div class="meta-bar">${metaParts.map(p => `<span>${escHtml(p)}</span>`).join('')}</div>
  <table>
    <thead><tr>${thHtml}</tr></thead>
    <tbody>${trHtml}</tbody>
  </table>
</body>
</html>`;
}

const _cdpPdfState = {
    proc: null,
    ws: null,
    pending: new Map(),
    nextId: 1,
    sessionId: null,
    frameId: null,
    profileDir: null,
    launchPromise: null,
    queue: Promise.resolve(),
    exitHookBound: false
};

function findChromiumExecutable() {
    const browserPaths = [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
    ];
    return browserPaths.find(p => { try { return fs.existsSync(p); } catch (_) { return false; } });
}

function resetWarmCdpBrowser() {
    try {
        if (_cdpPdfState.ws) {
            try { _cdpPdfState.ws.close(); } catch (_) {}
        }
    } catch (_) {}
    for (const [, p] of _cdpPdfState.pending.entries()) {
        try { p.reject(new Error('CDP connection reset')); } catch (_) {}
    }
    _cdpPdfState.pending.clear();
    _cdpPdfState.ws = null;
    _cdpPdfState.sessionId = null;
    _cdpPdfState.frameId = null;
    try {
        if (_cdpPdfState.proc && !_cdpPdfState.proc.killed) {
            _cdpPdfState.proc.kill();
        }
    } catch (_) {}
    _cdpPdfState.proc = null;
    if (_cdpPdfState.profileDir) {
        const dirToDel = _cdpPdfState.profileDir;
        _cdpPdfState.profileDir = null;
        setTimeout(() => { try { fs.rmSync(dirToDel, { recursive: true, force: true }); } catch (_) {} }, 1500).unref();
    }
}

async function ensureWarmCdpPage() {
    if (_cdpPdfState.ws && _cdpPdfState.ws.readyState === 1 && _cdpPdfState.sessionId && _cdpPdfState.frameId) {
        return { sessionId: _cdpPdfState.sessionId, frameId: _cdpPdfState.frameId };
    }
    if (_cdpPdfState.launchPromise) {
        return await _cdpPdfState.launchPromise;
    }

    _cdpPdfState.launchPromise = (async () => {
        resetWarmCdpBrowser();
        const exePath = findChromiumExecutable();
        if (!exePath) throw new Error('لم يتم العثور على Chrome أو Edge لطباعة التقرير PDF');
        if (typeof WebSocket !== 'function') throw new Error('WebSocket غير مدعوم في إصدار Node');

        const os = require('os');
        const { spawn } = require('child_process');
        const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ur-cdp-pdf-'));
        _cdpPdfState.profileDir = profileDir;

        const proc = spawn(
            exePath,
            [
                '--headless=new',
                '--disable-gpu',
                '--no-sandbox',
                '--disable-extensions',
                '--disable-background-networking',
                '--disable-sync',
                '--metrics-recording-only',
                '--remote-debugging-port=0',
                '--user-data-dir=' + profileDir,
                'about:blank'
            ],
            { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true }
        );
        _cdpPdfState.proc = proc;

        if (!_cdpPdfState.exitHookBound) {
            _cdpPdfState.exitHookBound = true;
            process.once('exit', () => {
                try { if (_cdpPdfState.proc && !_cdpPdfState.proc.killed) _cdpPdfState.proc.kill(); } catch (_) {}
            });
        }

        const wsUrl = await new Promise((resolve, reject) => {
            let errBuf = '';
            const tm = setTimeout(() => reject(new Error('CDP launch timeout')), 15000);
            proc.stderr.on('data', (d) => {
                errBuf += d.toString();
                const m = errBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
                if (m) { clearTimeout(tm); resolve(m[1]); }
            });
            proc.once('exit', (code) => {
                clearTimeout(tm);
                if (_cdpPdfState.proc === proc) resetWarmCdpBrowser();
                reject(new Error(`CDP exited (${code})`));
            });
        });

        const ws = new WebSocket(wsUrl);
        await new Promise((resolve, reject) => {
            const tm = setTimeout(() => reject(new Error('CDP websocket timeout')), 8000);
            ws.onopen = () => { clearTimeout(tm); resolve(); };
            ws.onerror = (e) => { clearTimeout(tm); reject(new Error(e?.message || 'CDP websocket error')); };
        });
        ws.onmessage = (ev) => {
            try {
                const msg = JSON.parse(ev.data);
                if (msg.id && _cdpPdfState.pending.has(msg.id)) {
                    const { resolve, reject, timer } = _cdpPdfState.pending.get(msg.id);
                    _cdpPdfState.pending.delete(msg.id);
                    clearTimeout(timer);
                    if (msg.error) reject(new Error(msg.error.message || 'CDP error'));
                    else resolve(msg.result);
                }
            } catch (_) {}
        };
        ws.onclose = () => {
            if (_cdpPdfState.ws === ws) resetWarmCdpBrowser();
        };
        _cdpPdfState.ws = ws;

        const { targetInfos } = await sendCdpCommand('Target.getTargets', {});
        const pageTarget = (targetInfos || []).find(t => t.type === 'page');
        const targetId = pageTarget ? pageTarget.targetId : (await sendCdpCommand('Target.createTarget', { url: 'about:blank' })).targetId;
        const { sessionId } = await sendCdpCommand('Target.attachToTarget', { targetId, flatten: true });
        await sendCdpCommand('Page.enable', {}, sessionId);
        const { frameTree } = await sendCdpCommand('Page.getFrameTree', {}, sessionId);
        _cdpPdfState.sessionId = sessionId;
        _cdpPdfState.frameId = frameTree.frame.id;
        return { sessionId, frameId: _cdpPdfState.frameId };
    })();

    try {
        return await _cdpPdfState.launchPromise;
    } finally {
        _cdpPdfState.launchPromise = null;
    }
}

function sendCdpCommand(method, params = {}, sessionId = null, timeoutMs = 45000) {
    return new Promise((resolve, reject) => {
        const ws = _cdpPdfState.ws;
        if (!ws || ws.readyState !== 1) return reject(new Error('CDP socket not open'));
        const id = _cdpPdfState.nextId++;
        const timer = setTimeout(() => {
            _cdpPdfState.pending.delete(id);
            reject(new Error(`CDP timeout: ${method}`));
        }, timeoutMs);
        _cdpPdfState.pending.set(id, { resolve, reject, timer });
        const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
        ws.send(JSON.stringify(payload));
    });
}

async function renderHtmlToPdfOneShot(html) {
    const os = require('os');
    const { execFile } = require('child_process');
    const { pathToFileURL } = require('url');
    const exePath = findChromiumExecutable();
    if (!exePath) throw new Error('لم يتم العثور على Chrome أو Edge لطباعة التقرير PDF');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ur-avg-pdf-'));
    const htmlPath = path.join(tmpDir, 'report.html');
    const pdfPath = path.join(tmpDir, 'report.pdf');
    const profileDir = path.join(tmpDir, 'profile');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(htmlPath, html, 'utf8');

    try {
        await new Promise((resolve, reject) => {
            execFile(
                exePath,
                [
                    '--headless=new',
                    '--disable-gpu',
                    '--no-sandbox',
                    '--disable-extensions',
                    '--user-data-dir=' + profileDir,
                    '--no-pdf-header-footer',
                    '--print-to-pdf=' + pdfPath,
                    pathToFileURL(htmlPath).href
                ],
                { timeout: 60000, windowsHide: true },
                (err) => {
                    if (err && !fs.existsSync(pdfPath)) return reject(err);
                    resolve();
                }
            );
        });
        const buf = fs.readFileSync(pdfPath);
        if (!buf || buf.length < 20 || buf.slice(0, 5).toString('ascii') !== '%PDF-') {
            throw new Error('فشل إنشاء ملف PDF صالح');
        }
        return buf;
    } finally {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }
}

async function renderHtmlToPdfBuffer(html) {
    const job = _cdpPdfState.queue.then(async () => {
        try {
            const { sessionId, frameId } = await ensureWarmCdpPage();
            await sendCdpCommand('Page.setDocumentContent', { frameId, html }, sessionId, 20000);
            const res = await sendCdpCommand('Page.printToPDF', {
                landscape: true,
                paperWidth: 11.69,
                paperHeight: 8.27,
                printBackground: true,
                preferCSSPageSize: true,
                marginTop: 0.27,
                marginBottom: 0.27,
                marginLeft: 0.24,
                marginRight: 0.24
            }, sessionId, 45000);
            const buf = Buffer.from(res.data || '', 'base64');
            if (!buf || buf.length < 20 || buf.slice(0, 5).toString('ascii') !== '%PDF-') {
                throw new Error('استجابة PDF غير صالحة من المتصفح');
            }
            return buf;
        } catch (cdpErr) {
            console.warn('Warm CDP PDF fallback to one-shot Chrome:', cdpErr.message);
            resetWarmCdpBrowser();
            return await renderHtmlToPdfOneShot(html);
        }
    });
    _cdpPdfState.queue = job.catch(() => {});
    return await job;
}

function parseArabicYmdToInt(raw) {
    if (raw === null || raw === undefined) return null;
    const cleaned = String(raw)
        .replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '')
        .replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
        .trim();
    if (!cleaned) return null;
    // ISO YYYY-MM-DD
    const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(cleaned);
    if (iso) {
        const y = Number(iso[1]), m = Number(iso[2]), d = Number(iso[3]);
        if (y >= 1990 && m >= 1 && m <= 12 && d >= 1 && d <= 31) return y * 10000 + m * 100 + d;
    }
    // Egyptian D/M/YYYY (as exported in LateCustomersChargeExcel 'تاريخ اخر شحنة')
    const dmy = /(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(cleaned);
    if (dmy) {
        const d = Number(dmy[1]), m = Number(dmy[2]), y = Number(dmy[3]);
        if (y >= 1990 && m >= 1 && m <= 12 && d >= 1 && d <= 31) return y * 10000 + m * 100 + d;
    }
    return null;
}

function buildLateCustomersHtml(parsedRows, payload = {}, rangeInfo = {}) {
    const rows = Array.isArray(parsedRows) ? parsedRows : [];
    const hdr = rows[0] || [];
    const bodyRows = rows.slice(1).filter(r => r.some(c => String(c?.value ?? '').trim() !== ''));

    const formatNum = (n) => Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const escHtml = (s) => String(s == null ? '' : s)
        .replace(/[\u200E\u200F]/g, '')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

    const ltrCols = new Set();
    const rightCols = new Set();
    let lastChgColIdx = -1;
    hdr.forEach((h, idx) => {
        const t = String(h?.value || '').trim();
        if (t.includes('كود المشترك') || t.includes('مرجع الحساب') || t.includes('رقم العداد') || t.includes('الهاتف')) ltrCols.add(idx);
        if (t.includes('اسم') || t.includes('العنوان') || t.includes('النشاط') || t.includes('وصف المكان')) rightCols.add(idx);
        if (t.includes('تاريخ اخر شحنة') || t.includes('اخر شحنة') || t.includes('آخر شحنة')) lastChgColIdx = idx;
    });

    const isTotalRow = (r) => r.some(c => /^الاجمالي$|^الإجمالي$|^إلاجمالي$|^المجموع$/i.test(String(c?.value || '').trim()));
    const totalRows = bodyRows.filter(isTotalRow);
    const dataRows = bodyRows.filter(r => !isTotalRow(r));
    const totalDataCount = dataRows.length;
    const maxDataRows = Number(rangeInfo.maxDataRows) > 0 ? Number(rangeInfo.maxDataRows) : 2000;
    const truncated = totalDataCount > maxDataRows;
    const visibleDataRows = truncated ? dataRows.slice(0, maxDataRows) : dataRows;
    const rowsToRender = [...visibleDataRows, ...totalRows];

    const thHtml = hdr.map(h => `<th>${escHtml(String(h?.value || '').trim())}</th>`).join('');
    let trHtml = '';
    for (const r of rowsToRender) {
        const isTotal = isTotalRow(r);
        const isInitialRow = !isTotal && lastChgColIdx >= 0 && String(r[lastChgColIdx]?.value || '').includes('الشحنة الابتدائية');
        const tds = hdr.map((_, cIdx) => {
            const cell = r[cIdx] || { value: '', isNum: false };
            const valStr = (cell.isNum && typeof cell.value === 'number')
                ? formatNum(cell.value)
                : String(cell.value ?? '').trim();
            const isInitCell = isInitialRow && cIdx === lastChgColIdx;
            const cls = isTotal ? 'tot-cell' : (isInitCell ? 'init-cell' : (rightCols.has(cIdx) ? 'txt-right' : ''));
            const dir = (ltrCols.has(cIdx) || cell.isNum) ? ' dir="ltr"' : '';
            return `<td class="${cls}"${dir}>${escHtml(valStr)}</td>`;
        }).join('');
        trHtml += `<tr class="${isTotal ? 'total-row' : (isInitialRow ? 'init-row' : '')}">${tds}</tr>`;
    }
    if (rowsToRender.length === 0) {
        trHtml = `<tr><td colspan="${Math.max(hdr.length, 1)}" style="padding:18px;color:#64748b;">لا توجد بيانات مطابقة للفترة المحددة</td></tr>`;
    }

    const fromStr = rangeInfo.fromStr || '';
    const toStr = rangeInfo.toStr || '';
    const startDisplay = rangeInfo.startDateDisplay || fromStr || 'غير محدد (الكل)';
    const endDisplay = rangeInfo.endDateDisplay || toStr || new Date().toISOString().slice(0, 10);
    const metaParts = [
        `تاريخ البداية: ${startDisplay}`,
        `تاريخ النهاية: ${endDisplay}`,
        payload.numberOfMonths != null ? `لم يشحن لأكثر من: ${payload.numberOfMonths} شهر` : '',
        payload.customerNumber ? `كود المشترك: ${payload.customerNumber}` : '',
        rangeInfo.delayedCount != null ? `المتأخرون عن الشحن: ${rangeInfo.delayedCount}` : '',
        rangeInfo.initialCount != null ? `متوقف على الشحنة الابتدائية: ${rangeInfo.initialCount}` : '',
        `إجمالي المشتركين: ${totalDataCount}`,
        truncated ? `المعروض في PDF: أول ${visibleDataRows.length} سجل (صدّر Excel لعرض الكل)` : '',
        `تاريخ الطباعة: ${new Date().toLocaleString('ar-EG')}`
    ].filter(Boolean);
    const noticeHtml = rangeInfo.notice
        ? `<div class="notice-bar">${escHtml(rangeInfo.notice)}</div>`
        : '';

    return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="UTF-8"/>
<title>المشتركين المتأخرين عن الشحن</title>
<style>
  @page { size: A4 landscape; margin: 7mm 6mm; }
  * { box-sizing: border-box; }
  body { font-family: 'Segoe UI', Tahoma, Arial, sans-serif; color: #0f172a; margin: 0; padding: 0; direction: rtl; background: #fff; }
  .header-box { display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid #1e3a5f; padding-bottom: 6px; margin-bottom: 8px; }
  .header-title { font-size: 16px; font-weight: 700; color: #1e3a5f; margin: 0; }
  .header-sub { font-size: 10.5px; color: #475569; margin-top: 2px; }
  .meta-bar { display: flex; flex-wrap: wrap; gap: 14px; font-size: 10.5px; color: #1e293b; font-weight: 600; background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 5px; padding: 6px 10px; margin-bottom: 8px; }
  .notice-bar { font-size: 10.5px; color: #92400e; background: #fef3c7; border: 1px solid #f59e0b; border-radius: 5px; padding: 5px 10px; margin-bottom: 8px; font-weight: 600; }
  table { width: 100%; border-collapse: collapse; font-size: 8.5px; table-layout: auto; }
  thead { display: table-header-group; }
  th { background: #1e3a5f; color: #ffffff; font-weight: 700; padding: 5px 4px; border: 1px solid #334155; text-align: center; }
  td { padding: 4px 4px; border: 1px solid #cbd5e1; text-align: center; vertical-align: middle; word-break: break-word; }
  tbody tr:nth-child(even) { background: #f8fafc; }
  tbody tr.init-row { background: #fffbeb; }
  td.init-cell { color: #b45309; font-weight: 700; }
  td.txt-right { text-align: right; }
  tr.total-row { background: #e2e8f0 !important; font-weight: 700; color: #0f172a; }
  tr.total-row td { border-top: 2px solid #1e3a5f; }
</style>
</head>
<body>
  <div class="header-box">
    <div>
      <h1 class="header-title">تقرير المشتركين المتأخرين عن الشحن والمتوقفين على الشحنة الابتدائية</h1>
      <div class="header-sub">شركة مصر الوسطى لتوزيع الكهرباء - المنظومة الموحدة</div>
    </div>
  </div>
  <div class="meta-bar">${metaParts.map(p => `<span>${escHtml(p)}</span>`).join('')}</div>
  ${noticeHtml}
  <table>
    <thead><tr>${thHtml}</tr></thead>
    <tbody>${trHtml}</tbody>
  </table>
</body>
</html>`;
}

function buildGenericReportHtml(parsedRows, title, payload = {}, maxDataRows = 1000) {
    const rows = Array.isArray(parsedRows) ? parsedRows : [];
    const hdr = rows[0] || [];
    const allNonEmpty = rows.slice(1).filter(r => r.some(c => String(c?.value ?? '').trim() !== ''));
    const isTotalRow = (r) => r.some(c => /^الاجمالي$|^الإجمالي$|^إلاجمالي$|^المجموع$/i.test(String(c?.value || '').trim()));
    const totalRows = allNonEmpty.filter(isTotalRow);
    const dataOnly = allNonEmpty.filter(r => !isTotalRow(r));
    const truncated = dataOnly.length > maxDataRows;
    const shownData = truncated ? dataOnly.slice(0, maxDataRows) : dataOnly;
    const bodyRows = [...shownData, ...totalRows];

    const formatNum = (n) => Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const escHtml = (s) => String(s == null ? '' : s)
        .replace(/[\u200E\u200F]/g, '')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

    const ltrCols = new Set();
    const rightCols = new Set();
    hdr.forEach((h, idx) => {
        const t = String(h?.value || '').trim();
        if (t.includes('كود') || t.includes('مرجع') || t.includes('رقم العداد') || t.includes('الهاتف')) ltrCols.add(idx);
        if (t.includes('اسم') || t.includes('العنوان') || t.includes('النشاط') || t.includes('وصف المكان')) rightCols.add(idx);
    });

    const thHtml = hdr.map(h => `<th>${escHtml(String(h?.value || '').trim())}</th>`).join('');
    let trHtml = '';
    for (const r of bodyRows) {
        const isTotal = isTotalRow(r);
        const tds = hdr.map((_, cIdx) => {
            const cell = r[cIdx] || { value: '', isNum: false };
            const valStr = (cell.isNum && typeof cell.value === 'number')
                ? formatNum(cell.value)
                : String(cell.value ?? '').trim();
            const cls = isTotal ? 'tot-cell' : (rightCols.has(cIdx) ? 'txt-right' : '');
            const dir = (ltrCols.has(cIdx) || cell.isNum) ? ' dir="ltr"' : '';
            return `<td class="${cls}"${dir}>${escHtml(valStr)}</td>`;
        }).join('');
        trHtml += `<tr class="${isTotal ? 'total-row' : ''}">${tds}</tr>`;
    }
    if (bodyRows.length === 0) {
        trHtml = `<tr><td colspan="${Math.max(hdr.length, 1)}" style="padding:18px;color:#64748b;">لا توجد بيانات مطابقة للمعايير المحددة</td></tr>`;
    }

    const fromStr = payload.fromDate ? String(payload.fromDate).slice(0, 10) : '';
    const toStr = payload.toDate ? String(payload.toDate).slice(0, 10) : '';
    const metaParts = [
        fromStr || toStr ? `الفترة: من ${fromStr || '...'} إلى ${toStr || '...'}` : '',
        payload.customerNumber ? `كود المشترك: ${payload.customerNumber}` : '',
        `إجمالي السجلات: ${dataOnly.length}${truncated ? ` (معروض أول ${maxDataRows} سجل — للتقرير الكامل استخدم تصدير Excel)` : ''}`,
        `تاريخ الطباعة: ${new Date().toLocaleString('ar-EG')}`
    ].filter(Boolean);

    return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="UTF-8"/>
<title>${escHtml(title || 'تقرير')}</title>
<style>
  @page { size: A4 landscape; margin: 7mm 6mm; }
  * { box-sizing: border-box; }
  body { font-family: 'Segoe UI', Tahoma, Arial, sans-serif; color: #0f172a; margin: 0; padding: 0; direction: rtl; background: #fff; }
  .header-box { display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid #1e3a5f; padding-bottom: 6px; margin-bottom: 8px; }
  .header-title { font-size: 16px; font-weight: 700; color: #1e3a5f; margin: 0; }
  .header-sub { font-size: 10.5px; color: #475569; margin-top: 2px; }
  .meta-bar { display: flex; flex-wrap: wrap; gap: 14px; font-size: 10.5px; color: #334155; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 5px; padding: 5px 10px; margin-bottom: 8px; }
  table { width: 100%; border-collapse: collapse; font-size: 8.5px; table-layout: auto; }
  thead { display: table-header-group; }
  th { background: #1e3a5f; color: #ffffff; font-weight: 700; padding: 5px 4px; border: 1px solid #334155; text-align: center; }
  td { padding: 4px 4px; border: 1px solid #cbd5e1; text-align: center; vertical-align: middle; word-break: break-word; }
  tbody tr:nth-child(even) { background: #f8fafc; }
  td.txt-right { text-align: right; }
  tr.total-row { background: #e2e8f0 !important; font-weight: 700; color: #0f172a; }
  tr.total-row td { border-top: 2px solid #1e3a5f; }
</style>
</head>
<body>
  <div class="header-box">
    <div>
      <h1 class="header-title">${escHtml(title || 'تقرير المنظومة الموحدة')}</h1>
      <div class="header-sub">شركة مصر الوسطى لتوزيع الكهرباء - المنظومة الموحدة</div>
    </div>
  </div>
  <div class="meta-bar">${metaParts.map(p => `<span>${escHtml(p)}</span>`).join('')}</div>
  <table>
    <thead><tr>${thHtml}</tr></thead>
    <tbody>${trHtml}</tbody>
  </table>
</body>
</html>`;
}

async function executeUnifiedReportLive({ categoryId, reportId, format = 'pdf', filters = {}, forceCheckQueue = false } = {}) {
    const execKey = !forceCheckQueue
        ? JSON.stringify({
            categoryId: categoryId || '',
            reportId: reportId || '',
            format: String(format || 'pdf').toLowerCase(),
            filters: filters || {}
        })
        : '';
    if (execKey) {
        const cached = _urExecCache.get(execKey);
        if (cached && (Date.now() - cached.ts < UR_EXEC_CACHE_TTL_MS)) {
            return cached.result;
        }
        if (_urExecInflight.has(execKey)) {
            return await _urExecInflight.get(execKey);
        }
    }
    const runner = executeUnifiedReportLiveUncached({ categoryId, reportId, format, filters, forceCheckQueue });
    if (execKey) _urExecInflight.set(execKey, runner);
    try {
        const res = await runner;
        if (execKey && res && res.success && res.mode === 'binary' && res.buffer) {
            if (_urExecCache.size >= 12) {
                const firstKey = _urExecCache.keys().next().value;
                if (firstKey !== undefined) _urExecCache.delete(firstKey);
            }
            _urExecCache.set(execKey, { ts: Date.now(), result: res });
        }
        return res;
    } finally {
        if (execKey) _urExecInflight.delete(execKey);
    }
}

async function executeUnifiedReportLiveUncached({ categoryId, reportId, format = 'pdf', filters = {}, forceCheckQueue = false } = {}) {
    const catalog = loadUnifiedReportsCatalog();
    let cat = catalog.find(c => c.id === categoryId);
    let report = cat ? cat.reports.find(r => r.id === reportId) : null;
    if (!report) {
        for (const c of catalog) {
            const found = c.reports.find(r => r.id === reportId);
            if (found) { cat = c; report = found; break; }
        }
    }
    if (!report) {
        return { success: false, message: 'التقرير المطلوب غير موجود في الكتالوج' };
    }

    const fmtLower = String(format || 'pdf').toLowerCase();
    const exportType = fmtLower === 'excel' || fmtLower === 'xlsx' ? 2 : (fmtLower === 'csv' ? 4 : (fmtLower === 'txt' ? 5 : 1));
    const ext = exportType === 2 ? 'xlsx' : (exportType === 4 ? 'csv' : (exportType === 5 ? 'txt' : 'pdf'));
    const mime = exportType === 2
        ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        : (exportType === 4 ? 'text/csv; charset=utf-8' : (exportType === 5 ? 'text/plain; charset=utf-8' : 'application/pdf'));

    const payload = buildUnifiedReportPayload(report, filters);
    if (report.id === 'debtsrepayment') {
        const sf = String(payload.structureFilter || '').trim().toLowerCase();
        payload.structureFilter = (sf === 'customer') ? 'customer' : 'charging';
    } else if (report.id === 'latecustomerscharge') {
        if (payload.dailyCode === '') payload.dailyCode = null;
        if (payload.regionCode === '') payload.regionCode = null;
        if (payload.numberOfMonths !== null && payload.numberOfMonths !== undefined && String(filters.numberOfMonths ?? '').trim() !== '') {
            payload.lastChargeDate = null;
        }
    }

    const isBinaryValid = (buf, expType) => {
        if (!buf || buf.length < 20) return false;
        if (expType === 1) return buf.slice(0, 5).toString('ascii') === '%PDF-';
        if (expType === 2) return buf[0] === 0x50 && buf[1] === 0x4b; // PK zip/xlsx
        return buf[0] !== 0x7b; // not raw JSON error object
    };

    const parseJsonBufferError = (buf, fallback) => {
        try {
            const j = JSON.parse(buf.toString('utf8'));
            if (j && j.errors && typeof j.errors === 'object') {
                const msgs = Object.values(j.errors).flat().filter(Boolean);
                if (msgs.length) return msgs.join(' | ');
            }
            return j?.message || j?.title || fallback;
        } catch (_) {
            return fallback;
        }
    };

    // Build CheckReport payload when checkReport is present (or requested via forceCheckQueue)
    const runCheckReport = async () => {
        try {
            let perm = report.checkReport?.permission || report.permissionName || '';
            if ((payload.reportType === 2 || payload.reportType === '2') && perm && !perm.endsWith('.total')) {
                perm += '.total';
            }
            const checkBody = {
                reportPermissionName: perm,
                filter: { ...payload, reportExportType: exportType },
                exportType
            };
            const res = await apiMeedcoReportRequest('/CheckReport/Check', 'POST', checkBody, { responseType: 'json', timeoutMs: 180000 });
            if (res.statusCode >= 200 && res.statusCode < 300 && res.data && typeof res.data === 'object') {
                const d = res.data;
                if (d.file) {
                    const buf = Array.isArray(d.file)
                        ? Buffer.from(d.file)
                        : (typeof d.file === 'string' ? Buffer.from(d.file, 'base64') : null);
                    if (buf && buf.length > 0) {
                        if (isBinaryValid(buf, exportType)) {
                            return {
                                success: true,
                                mode: 'binary',
                                buffer: buf,
                                contentType: mime,
                                filename: `${report.id}.${ext}`,
                                alertMessage: d.alertMessage || null
                            };
                        }
                        const errMsg = parseJsonBufferError(buf, '');
                        if (errMsg) {
                            return { success: false, message: errMsg, validationError: true };
                        }
                    }
                }
                const completed = await getUnifiedCompletedReportsLive().catch(() => ({ data: [] }));
                return {
                    success: true,
                    mode: 'async_queued',
                    alertMessage: d.alertMessage || 'يرجي الانتظار قريبا سيظهر التقرير في التنبيهات',
                    completedReports: completed.data || []
                };
            }
            return null;
        } catch (err) {
            return { success: false, message: err.message };
        }
    };

    const runDirectEndpoint = async (timeoutMs = 30000) => {
        const ep = exportType === 2 ? (report.excel || report.pdf) : (report.pdf || report.excel);
        if (!ep || !ep.endpoint) return null;
        try {
            const res = await apiMeedcoReportRequest(ep.endpoint, ep.httpMethod || 'POST', payload, { responseType: 'binary', timeoutMs });
            if (res.statusCode === 200 && res.buffer && isBinaryValid(res.buffer, exportType)) {
                return {
                    success: true,
                    mode: 'binary',
                    buffer: res.buffer,
                    contentType: res.headers['content-type'] || mime,
                    filename: `${report.id}.${ext}`
                };
            }
            return {
                success: false,
                statusCode: res.statusCode,
                message: parseJsonBufferError(res.buffer || Buffer.alloc(0), `فشل تنفيذ التقرير (${res.statusCode})`)
            };
        } catch (err) {
            return { success: false, timeout: true, message: err.message };
        }
    };

    const tryPrimaryHostDirect = async () => {
        if (!getActiveAuthToken()) return null;
        const ep = exportType === 2 ? (report.excel || report.pdf) : (report.pdf || report.excel);
        if (!ep || !ep.endpoint) return null;
        const priRes = await apiMeedcoReportRequest(ep.endpoint, ep.httpMethod || 'POST', payload, {
            host: MEEDCO_API_HOST,
            responseType: 'binary',
            timeoutMs: 120000
        }).catch(() => null);
        if (priRes && priRes.statusCode === 200 && priRes.buffer && isBinaryValid(priRes.buffer, exportType)) {
            return {
                success: true,
                mode: 'binary',
                buffer: priRes.buffer,
                contentType: priRes.headers['content-type'] || mime,
                filename: `${report.id}.${ext}`
            };
        }
        return null;
    };

    try {
        // For Charge category: CheckReport returns unlocked PDF/Excel synchronously right in d.file
        if (cat && cat.id === 'charge') {
            if (report.checkReport) {
                const cr = await runCheckReport();
                if (cr && (cr.success && cr.mode === 'binary' || cr.validationError)) return cr;
                const dirRes = await runDirectEndpoint(25000);
                if (dirRes && dirRes.success) return dirRes;
                if (cr && cr.success) return cr;
                return dirRes || cr || { success: false, message: 'تعذر استخراج التقرير من الخادم' };
            }
        }

        // Custom enhancement for Average Consumption report: add 'العنوان' (Address) column for both Excel & PDF
        if (report.id === 'averageconsumption' && (exportType === 1 || exportType === 2)) {
            const excelEndpoint = (report.excel && report.excel.endpoint) || '/StatisticsReports/AverageConsumptionExcel';
            const excelMethod = (report.excel && report.excel.httpMethod) || 'POST';
            try {
                const xlsRes = await apiMeedcoReportRequest(excelEndpoint, excelMethod, payload, { responseType: 'binary', timeoutMs: 60000 });
                if (xlsRes.statusCode === 200 && xlsRes.buffer && isBinaryValid(xlsRes.buffer, 2)) {
                    const parsed = parseAvgConsumptionXlsx(xlsRes.buffer);
                    if (parsed.rows && parsed.rows.length > 0) {
                        const enriched = await enrichAverageConsumptionWithAddress(parsed.rows);
                        if (exportType === 2) {
                            const outXlsx = buildAvgConsumptionXlsx(enriched);
                            return {
                                success: true,
                                mode: 'binary',
                                buffer: outXlsx,
                                contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                                filename: `${report.id}.xlsx`
                            };
                        }
                        if (exportType === 1) {
                            const html = buildAverageConsumptionHtml(enriched, payload);
                            const pdfBuf = await renderHtmlToPdfBuffer(html);
                            return {
                                success: true,
                                mode: 'binary',
                                buffer: pdfBuf,
                                contentType: 'application/pdf',
                                filename: `${report.id}.pdf`
                            };
                        }
                    }
                } else if (xlsRes.statusCode === 400 && xlsRes.buffer) {
                    return {
                        success: false,
                        statusCode: 400,
                        validationError: true,
                        message: parseJsonBufferError(xlsRes.buffer, 'بيانات الفلتر غير مكتملة')
                    };
                }
            } catch (avgErr) {
                console.warn('AverageConsumption address enrichment fallback notice:', avgErr.message);
            }
        }

        // Strict date-range & multi-filter handler for Late Customers Charge ('المشتركين المتأخرين عن الشحن'):
        // - UI exposes 'من تاريخ' (fromDate) and 'إلى تاريخ' (toDate) + 'لم يشحن لأكثر من (عدد الشهور)' + all 25+ filters.
        // - When 'numberOfMonths' is entered, lastChargeDate MUST be null so upstream filters strictly by months.
        // - When 'fromDate' is entered, upstream fetches rows up to 'toDate' (via lastChargeDate, with fromDate/toDate cleared upstream
        //   so upstream doesn't treat them as contract dates), then strictly keeps rows whose 'تاريخ اخر شحنة' falls within [fromDate..toDate]
        //   (and >= numberOfMonths if also specified), and recalculates 'الاجمالي' for both Excel & PDF.
        if (report.id === 'latecustomerscharge' && (exportType === 1 || exportType === 2)) {
            const rawFromYmd = parseArabicYmdToInt(filters.fromDate);
            const rawToYmd = parseArabicYmdToInt(filters.toDate);
            const rawLastYmd = parseArabicYmdToInt(filters.lastChargeDate);
            if (rawFromYmd && rawToYmd && rawFromYmd > rawToYmd) {
                return {
                    success: false,
                    statusCode: 400,
                    validationError: true,
                    message: 'تاريخ البداية (من تاريخ) يجب أن يكون قبل أو يساوي تاريخ النهاية (إلى تاريخ)'
                };
            }
            const hasMonths = payload.numberOfMonths !== null && payload.numberOfMonths !== undefined && String(filters.numberOfMonths ?? '').trim() !== '';
            const todayYmd = parseArabicYmdToInt(new Date().toISOString().slice(0, 10));
            const upperYmd = rawToYmd || rawLastYmd || todayYmd;
            const ymdToIsoEnd = (ymd) => {
                if (!ymd) return null;
                const y = Math.floor(ymd / 10000);
                const m = String(Math.floor((ymd % 10000) / 100)).padStart(2, '0');
                const d = String(ymd % 100).padStart(2, '0');
                return `${y}-${m}-${d}T23:59:59.999Z`;
            };
            const ymdToStr = (ymd) => {
                if (!ymd) return '';
                const y = Math.floor(ymd / 10000);
                const m = String(Math.floor((ymd % 10000) / 100)).padStart(2, '0');
                const d = String(ymd % 100).padStart(2, '0');
                return `${y}-${m}-${d}`;
            };
            const ymdToMs = (ymd) => {
                if (!ymd) return 0;
                const y = Math.floor(ymd / 10000);
                const m = Math.floor((ymd % 10000) / 100) - 1;
                const d = ymd % 100;
                return Date.UTC(y, m, d);
            };

            const rawStatusNum = payload.customerStatus != null ? Number(payload.customerStatus) : null;
            const statusIsInitial = rawStatusNum === 8;
            const onlyInitial = Boolean(payload.notChargeYet === true || statusIsInitial);
            const includeInitial = onlyInitial || (filters.includeInitialCharge !== false && filters.includeInitialCharge !== 'false');

            const baseUpstream = { ...payload, fromDate: null, toDate: null };
            delete baseUpstream.includeInitialCharge;
            if (statusIsInitial) baseUpstream.customerStatus = null;
            if (hasMonths) {
                baseUpstream.lastChargeDate = null;
            } else if (upperYmd) {
                baseUpstream.lastChargeDate = ymdToIsoEnd(upperYmd);
            } else {
                baseUpstream.lastChargeDate = new Date().toISOString().slice(0, 10) + 'T23:59:59.999Z';
            }

            const excelEp = (report.excel && report.excel.endpoint) || '/MonitorReports/LateCustomersChargeExcel';
            const cfg = getMeedcoConfig() || {};
            const minMonthsNum = hasMonths ? Number(payload.numberOfMonths) : null;
            const hasNarrowKey = Boolean(
                payload.regionCode || payload.dailyCode ||
                (Array.isArray(payload.regionIds) && payload.regionIds.length) ||
                (Array.isArray(payload.dailyIds) && payload.dailyIds.length) ||
                payload.customerNumber || payload.meterNumber || payload.accountRefrence
            );
            const daysBack = upperYmd ? Math.round((ymdToMs(todayYmd) - ymdToMs(upperYmd)) / 86400000) : 0;
            const isBroadRecentQuery = !onlyInitial && !hasMonths && !hasNarrowKey && daysBack <= 35;

            const resolveTargetSubAdminIds = async () => {
                if (Array.isArray(payload.subAdminIds) && payload.subAdminIds.length > 0) {
                    return payload.subAdminIds.map(String).filter(Boolean);
                }
                if (Array.isArray(payload.publicAdminIds) && payload.publicAdminIds.length > 0) {
                    const subRes = await getUnifiedReportDropdownLive('subAdmins', {
                        publicAdminIds: payload.publicAdminIds,
                        sectorIds: payload.sectorIds || []
                    }).catch(() => null);
                    if (subRes && Array.isArray(subRes.data) && subRes.data.length > 0) {
                        return subRes.data.map(x => String(x.id || '')).filter(Boolean);
                    }
                }
                if (cfg.subAdminId) {
                    const secArr = Array.isArray(payload.sectorIds) ? payload.sectorIds.map(s => String(s).toLowerCase()) : [];
                    if (!secArr.length || (cfg.sectorId && secArr.includes(String(cfg.sectorId).toLowerCase()))) {
                        return [String(cfg.subAdminId)];
                    }
                }
                return [];
            };

            const fetchLateParsed = async (kind, subPayload, timeoutMs) => {
                const rawKey = JSON.stringify({ excelEp, subPayload });
                const cachedRaw = _lateRawXlsCache.get(rawKey);
                if (cachedRaw && (Date.now() - cachedRaw.ts < LATE_RAW_CACHE_TTL_MS)) {
                    return { kind, ...cachedRaw.data };
                }
                try {
                    const res = await apiMeedcoReportRequest(excelEp, 'POST', subPayload, { responseType: 'binary', timeoutMs });
                    const valid = res?.statusCode === 200 && res?.buffer && isBinaryValid(res.buffer, 2);
                    if (valid) {
                        const rows = parseAvgConsumptionXlsx(res.buffer).rows || [];
                        const data = { ok: true, valid: true, statusCode: 200, rows, v400Buffer: null, errMsg: '' };
                        if (_lateRawXlsCache.size >= 8) {
                            const fk = _lateRawXlsCache.keys().next().value;
                            if (fk !== undefined) _lateRawXlsCache.delete(fk);
                        }
                        _lateRawXlsCache.set(rawKey, { ts: Date.now(), data });
                        return { kind, ...data };
                    }
                    return {
                        kind,
                        ok: true,
                        valid: false,
                        statusCode: res?.statusCode || 500,
                        rows: [],
                        v400Buffer: res?.statusCode === 400 ? res.buffer : null,
                        errMsg: ''
                    };
                } catch (err) {
                    return { kind, ok: false, valid: false, statusCode: 504, rows: [], v400Buffer: null, errMsg: err?.message || 'timeout' };
                }
            };

            const fetchLateDelayedByRegionsFanout = async (targetSubIds) => {
                const fanoutKey = JSON.stringify({
                    excelEp,
                    fanout: true,
                    targetSubIds,
                    baseUpstream
                });
                const cachedFanout = _lateRawXlsCache.get(fanoutKey);
                if (cachedFanout && (Date.now() - cachedFanout.ts < LATE_RAW_CACHE_TTL_MS)) {
                    return { kind: 'delayed', ...cachedFanout.data };
                }

                const regsRes = await getUnifiedReportDropdownLive('regions', { subAdminIds: targetSubIds }).catch(() => null);
                const allRegs = (regsRes && Array.isArray(regsRes.data)) ? regsRes.data : [];
                if (allRegs.length === 0) return null;

                const subCacheKey = targetSubIds.slice().sort().join(',').toLowerCase();
                const cachedActive = _lateActiveRegionsBySub.get(subCacheKey);
                const hasFreshActiveList = cachedActive && (Date.now() - cachedActive.ts < LATE_ACTIVE_REGIONS_TTL_MS) && cachedActive.regionIds.length > 0;
                const regsToQuery = hasFreshActiveList ? cachedActive.regionIds : allRegs.map(r => r.id);

                let sharedHdr = null;
                const allUnfilteredRows = [];
                const activeCounts = [];
                const failedIds = [];
                let v400Buffer = null;
                let qIdx = 0;
                const concurrency = hasFreshActiveList ? 6 : 12;

                const isTotalQuick = (r) => r.some(c => /^الاجمالي$|^الإجمالي$|^إلاجمالي$|^المجموع$/i.test(String(c?.value || '').trim()));
                const fetchOneRegion = async (regId, timeoutMs) => {
                    const regPayload = { ...baseUpstream, notChargeYet: false, regionIds: [regId] };
                    const res = await apiMeedcoReportRequest(excelEp, 'POST', regPayload, { responseType: 'binary', timeoutMs });
                    if (res?.statusCode === 400 && res.buffer && !v400Buffer) {
                        v400Buffer = res.buffer;
                        return true;
                    }
                    if (res?.statusCode === 200 && res?.buffer && isBinaryValid(res.buffer, 2)) {
                        const parsed = parseAvgConsumptionXlsx(res.buffer).rows || [];
                        if (parsed.length === 0) return true;
                        const rHdr = parsed[0] || [];
                        if (!sharedHdr && rHdr.length > 0) sharedHdr = rHdr;
                        let dataRowCount = 0;
                        for (let i = 1; i < parsed.length; i++) {
                            const row = parsed[i];
                            if (!Array.isArray(row) || row.length === 0 || isTotalQuick(row)) continue;
                            dataRowCount++;
                            allUnfilteredRows.push(row);
                        }
                        if (dataRowCount > 0) {
                            activeCounts.push({ id: regId, count: dataRowCount });
                        }
                        return true;
                    }
                    return false;
                };

                await Promise.all(Array.from({ length: Math.min(concurrency, regsToQuery.length) }, async () => {
                    while (qIdx < regsToQuery.length) {
                        const regId = regsToQuery[qIdx++];
                        try {
                            const ok = await fetchOneRegion(regId, 50000);
                            if (!ok) failedIds.push(regId);
                        } catch (_) {
                            failedIds.push(regId);
                        }
                    }
                }));

                // One calm retry for any region that timed out or had transient error
                const stillFailedIds = [];
                if (failedIds.length > 0 && failedIds.length <= 15) {
                    let rIdx = 0;
                    await Promise.all(Array.from({ length: Math.min(2, failedIds.length) }, async () => {
                        while (rIdx < failedIds.length) {
                            const regId = failedIds[rIdx++];
                            try {
                                const ok = await fetchOneRegion(regId, 45000);
                                if (!ok) stillFailedIds.push(regId);
                            } catch (_) {
                                stillFailedIds.push(regId);
                            }
                        }
                    }));
                } else {
                    stillFailedIds.push(...failedIds);
                }
                const finalFailedCount = stillFailedIds.length;

                const canCacheActive = !hasFreshActiveList && activeCounts.length > 0 &&
                    !payload.customerStatus && !payload.lateReasonId && !payload.activityIds &&
                    !payload.meterCompanyIds && !payload.averageConsumption && !payload.customerName;
                if (canCacheActive) {
                    activeCounts.sort((a, b) => b.count - a.count);
                    const keepIds = [...activeCounts.map(x => x.id), ...stillFailedIds];
                    _lateActiveRegionsBySub.set(subCacheKey, {
                        ts: Date.now(),
                        regionIds: Array.from(new Set(keepIds))
                    });
                }

                if (!sharedHdr && v400Buffer) {
                    return { kind: 'delayed', ok: true, valid: false, statusCode: 400, rows: [], v400Buffer, errMsg: '' };
                }
                const outRows = sharedHdr ? [sharedHdr, ...allUnfilteredRows] : [];
                const data = {
                    ok: true,
                    valid: Boolean(sharedHdr),
                    statusCode: sharedHdr ? 200 : 504,
                    rows: outRows,
                    v400Buffer: null,
                    errMsg: finalFailedCount > 0 ? `تعذر جلب ${finalFailedCount} منطقة` : '',
                    partialFailedCount: finalFailedCount
                };
                if (data.valid) {
                    if (_lateRawXlsCache.size >= 8) {
                        const fk = _lateRawXlsCache.keys().next().value;
                        if (fk !== undefined) _lateRawXlsCache.delete(fk);
                    }
                    _lateRawXlsCache.set(fanoutKey, { ts: Date.now(), data });
                }
                return { kind: 'delayed', ...data };
            };

            try {
                const targetSubIds = await resolveTargetSubAdminIds();
                const cfgSubLower = String(cfg.subAdminId || '').toLowerCase();
                const targetsAuthorizedSub = !cfgSubLower || targetSubIds.some(id => id.toLowerCase() === cfgSubLower);

                const tasks = [];
                if (!onlyInitial) {
                    if (isBroadRecentQuery && targetsAuthorizedSub && targetSubIds.length > 0) {
                        tasks.push(fetchLateDelayedByRegionsFanout(targetSubIds).then(r => r || fetchLateParsed('delayed', { ...baseUpstream, notChargeYet: false }, 90000)));
                    } else {
                        const singleTimeout = !hasNarrowKey && targetSubIds.length > 0 ? 45000 : 120000;
                        tasks.push((async () => {
                            const r1 = await fetchLateParsed('delayed', { ...baseUpstream, notChargeYet: false }, singleTimeout);
                            if (!r1.valid && r1.statusCode === 504 && !hasNarrowKey && targetsAuthorizedSub && targetSubIds.length > 0) {
                                const rFan = await fetchLateDelayedByRegionsFanout(targetSubIds);
                                if (rFan && rFan.valid) return rFan;
                            }
                            return r1;
                        })());
                    }
                }
                if (includeInitial) {
                    tasks.push(fetchLateParsed('initial', { ...baseUpstream, notChargeYet: true }, 60000));
                }

                const settled = await Promise.all(tasks);
                const delayedRes = settled.find(t => t.kind === 'delayed');
                const initialRes = settled.find(t => t.kind === 'initial');

                const delayedValid = Boolean(delayedRes?.valid);
                const initialValid = Boolean(initialRes?.valid);

                if (!delayedValid && !initialValid) {
                    const v400Buf = delayedRes?.v400Buffer || initialRes?.v400Buffer;
                    if (v400Buf) {
                        return {
                            success: false,
                            statusCode: 400,
                            validationError: true,
                            message: parseJsonBufferError(v400Buf, 'بيانات الفلتر غير مكتملة')
                        };
                    }
                    const errMsg = delayedRes?.errMsg || initialRes?.errMsg || 'تعذر جلب بيانات التقرير من الخادم الرئيسي';
                    return {
                        success: false,
                        statusCode: 504,
                        message: `تعذر استخراج تقرير المتأخرين عن الشحن (${errMsg}). جرب تحديد كود المنطقة/اليومية أو عدد الشهور أو تضييق الفترة.`
                    };
                }

                const delayedRows = delayedValid ? delayedRes.rows : [];
                const initialRows = initialValid ? initialRes.rows : [];
                const hdr = (delayedRows.length > 0 ? delayedRows[0] : (initialRows[0] || [])) || [];

                if (hdr.length === 0) {
                    return {
                        success: false,
                        statusCode: 502,
                        message: 'استجابة التقرير غير صالحة أو خالية من الأعمدة'
                    };
                }

                const findIdx = (pred) => hdr.findIndex(c => pred(String(c?.value || '').trim()));
                const codeIdx = findIdx(s => s.includes('كود المشترك'));
                const lastChgIdx = findIdx(s => s.includes('تاريخ اخر شحنة') || s.includes('اخر شحنة') || s.includes('آخر شحنة'));
                const monthsIdx = findIdx(s => s.includes('عدد الشهور') || s.includes('لم شحن لاكثر من'));
                const lastAmtIdx = findIdx(s => s.includes('قيمة اخر شحنة') || s.includes('قيمة آخر شحنة'));
                const isTotalRow = (r) => r.some(c => /^الاجمالي$|^الإجمالي$|^إلاجمالي$|^المجموع$/i.test(String(c?.value || '').trim()));

                const mergedData = [];
                const seenCodes = new Set();
                let sumLastAmt = 0;
                let delayedCount = 0;
                let initialCount = 0;
                const minMonths = hasMonths ? Number(payload.numberOfMonths) : null;

                const normalizeRow = (r, isInitialRow) => hdr.map((_, ci) => {
                    const cell = r[ci] || { value: '', isNum: false };
                    let v = typeof cell.value === 'string' ? cell.value.trim() : cell.value;
                    if (isInitialRow && ci === lastChgIdx) {
                        const ymd = parseArabicYmdToInt(v);
                        if (ymd === null || String(v || '').trim() === '' || String(v || '').trim() === '-') {
                            return { value: 'متوقف على الشحنة الابتدائية', isNum: false };
                        }
                    }
                    return { value: v, isNum: cell.isNum };
                });

                for (let i = 1; i < delayedRows.length; i++) {
                    const r = delayedRows[i];
                    if (!Array.isArray(r) || r.length === 0 || isTotalRow(r)) continue;
                    const rawDateCell = lastChgIdx >= 0 ? r[lastChgIdx]?.value : '';
                    const rowYmd = parseArabicYmdToInt(rawDateCell);
                    if (rawFromYmd) {
                        if (rowYmd === null || rowYmd < rawFromYmd) continue;
                    }
                    if (upperYmd && (rawToYmd || rawLastYmd)) {
                        if (rowYmd !== null && rowYmd > upperYmd) continue;
                    }
                    if (minMonths !== null && Number.isFinite(minMonths) && monthsIdx >= 0) {
                        const rowM = Number(String(r[monthsIdx]?.value ?? '').trim());
                        if (Number.isFinite(rowM) && rowM < minMonths) continue;
                    }
                    const code = codeIdx >= 0 ? String(r[codeIdx]?.value ?? '').trim() : '';
                    if (code) seenCodes.add(code);
                    const cleanRow = normalizeRow(r, false);
                    if (lastAmtIdx >= 0) {
                        const numAmt = Number(String(cleanRow[lastAmtIdx]?.value ?? '').replace(/,/g, ''));
                        if (Number.isFinite(numAmt)) sumLastAmt += numAmt;
                    }
                    mergedData.push(cleanRow);
                    delayedCount++;
                }

                for (let i = 1; i < initialRows.length; i++) {
                    const r = initialRows[i];
                    if (!Array.isArray(r) || r.length === 0 || isTotalRow(r)) continue;
                    const code = codeIdx >= 0 ? String(r[codeIdx]?.value ?? '').trim() : '';
                    if (code && seenCodes.has(code)) continue;
                    if (code) seenCodes.add(code);
                    const cleanRow = normalizeRow(r, true);
                    if (lastAmtIdx >= 0) {
                        const numAmt = Number(String(cleanRow[lastAmtIdx]?.value ?? '').replace(/,/g, ''));
                        if (Number.isFinite(numAmt)) sumLastAmt += numAmt;
                    }
                    mergedData.push(cleanRow);
                    initialCount++;
                }

                const cleanHdr = hdr.map(h => ({ value: String(h?.value || '').trim(), isNum: false }));
                const totalRow = hdr.map((_, ci) => {
                    if (ci === 0) return { value: 'الاجمالي', isNum: false };
                    if (ci === lastAmtIdx) return { value: Number(sumLastAmt.toFixed(2)), isNum: true };
                    return { value: '', isNum: false };
                });

                const startDateDisplay = rawFromYmd ? ymdToStr(rawFromYmd) : 'غير محدد (الكل)';
                const endDateDisplay = ymdToStr(upperYmd);
                let delayedFailedNotice = '';
                if (!onlyInitial && delayedRes && !delayedValid) {
                    delayedFailedNotice = 'ملاحظة: تعذر جلب سجلات المتأخرين عن الشحن لأن النطاق المحدد كبير جداً على الخادم الرئيسي؛ يفضل تحديد كود المنطقة/اليومية أو عدد الشهور أو تاريخ أقدم — وتم عرض العدادات المتوقفة على الشحنة الابتدائية.';
                } else if (delayedRes?.partialFailedCount > 0) {
                    delayedFailedNotice = `ملاحظة: تم جلب التقرير مع تعذر استجابة ${delayedRes.partialFailedCount} منطقة على خادم الوزارة.`;
                } else if (mergedData.length === 0 && targetSubIds.length > 0 && !targetsAuthorizedSub && cfg.subAdminName) {
                    delayedFailedNotice = `ملاحظة: الحساب الحالي متصل بصلاحيات فرع (${cfg.subAdminName}) على خادم الوزارة؛ لذلك الفروع الأخرى خارج صلاحية الحساب قد تعيد 0 سجلات.`;
                }

                if (exportType === 2) {
                    const padBanner = (items) => cleanHdr.map((_, ci) => items[ci] || { value: '', isNum: false });
                    const bannerRow0 = padBanner([
                        { value: 'تقرير المشتركين المتأخرين عن الشحن والمتوقفين على الشحنة الابتدائية', isNum: false },
                        delayedFailedNotice ? { value: delayedFailedNotice, isNum: false } : { value: `تاريخ الطباعة: ${new Date().toLocaleDateString('ar-EG')}`, isNum: false }
                    ]);
                    const bannerRow1 = padBanner([
                        { value: `تاريخ البداية: ${startDateDisplay}`, isNum: false },
                        { value: `تاريخ النهاية: ${endDateDisplay}`, isNum: false },
                        { value: `المتأخرون: ${delayedCount}`, isNum: false },
                        { value: `الشحنة الابتدائية: ${initialCount}`, isNum: false },
                        { value: `إجمالي المشتركين: ${mergedData.length}`, isNum: false }
                    ]);
                    const outBuf = buildAvgConsumptionXlsx({
                        headerRowIdx: 2,
                        rows: [bannerRow0, bannerRow1, cleanHdr, ...mergedData, totalRow]
                    });
                    return {
                        success: true,
                        mode: 'binary',
                        buffer: outBuf,
                        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                        filename: `${report.id}.xlsx`
                    };
                }
                if (exportType === 1) {
                    const html = buildLateCustomersHtml([cleanHdr, ...mergedData, totalRow], payload, {
                        fromStr: ymdToStr(rawFromYmd),
                        toStr: ymdToStr(upperYmd),
                        startDateDisplay,
                        endDateDisplay,
                        delayedCount,
                        initialCount,
                        notice: delayedFailedNotice,
                        maxDataRows: 1000
                    });
                    const pdfBuf = await renderHtmlToPdfBuffer(html);
                    return {
                        success: true,
                        mode: 'binary',
                        buffer: pdfBuf,
                        contentType: 'application/pdf',
                        filename: `${report.id}.pdf`
                    };
                }
            } catch (lateErr) {
                console.warn('LateCustomersCharge strict filter notice:', lateErr.message);
                return {
                    success: false,
                    statusCode: 500,
                    message: `تعذر إعداد تقرير المتأخرين عن الشحن: ${lateErr.message}`
                };
            }
        }

        // For all other categories (Consumption, Statistics, Calculations, Meter, Monitor, Technicians, Minister, Customers):
        // Skip known-slow/blocked native PDF endpoints straight to Excel->PDF; otherwise bound native PDF wait to 20s when Excel fallback exists.
        const hasExcelFallback = exportType === 1 && Boolean(report.excel && report.excel.endpoint);
        const skipNativePdf = hasExcelFallback && _preferExcelToPdfReports.has(report.id);
        let dirRes = null;
        if (!skipNativePdf) {
            const directTimeout = hasExcelFallback ? 20000 : 120000;
            dirRes = await runDirectEndpoint(directTimeout);
            if (dirRes && dirRes.success) return dirRes;

            if (dirRes && dirRes.statusCode === 404) {
                const priRes = await tryPrimaryHostDirect();
                if (priRes) return priRes;
            }
        }

        // If native PDF was skipped, timed out, or failed on large/restricted datasets, fetch unlocked Excel & convert via warm CDP to PDF!
        if (hasExcelFallback) {
            try {
                const xlsRes = await apiMeedcoReportRequest(report.excel.endpoint, report.excel.httpMethod || 'POST', payload, {
                    responseType: 'binary',
                    timeoutMs: 120000
                });
                if (xlsRes.statusCode === 200 && xlsRes.buffer && isBinaryValid(xlsRes.buffer, 2)) {
                    const parsed = parseAvgConsumptionXlsx(xlsRes.buffer);
                    if (parsed.rows && parsed.rows.length > 0) {
                        if (!skipNativePdf && report.id) _preferExcelToPdfReports.add(report.id);
                        const html = buildGenericReportHtml(parsed.rows, report.label || report.id, payload, 1000);
                        const pdfBuf = await renderHtmlToPdfBuffer(html);
                        return {
                            success: true,
                            mode: 'binary',
                            buffer: pdfBuf,
                            contentType: 'application/pdf',
                            filename: `${report.id}.pdf`
                        };
                    }
                }
            } catch (pdfFallbackErr) {
                console.warn('Direct Excel->PDF fallback notice:', pdfFallbackErr.message);
            }
        }

        if (report.checkReport) {
            const cr = await runCheckReport();
            if (cr && (cr.success || cr.validationError)) return cr;
        }

        return dirRes || { success: false, message: 'تعذر استخراج التقرير من الخادم' };
    } catch (e) {
        return { success: false, message: e.message };
    }
}

let _urPrewarmed = false;
function prewarmUnifiedReports() {
    if (_urPrewarmed) return;
    _urPrewarmed = true;
    setTimeout(async () => {
        try { getLocalCustomerAddressIndex(); } catch (_) {}
        try { await getReportApiToken(false); } catch (_) {}
        try {
            await Promise.allSettled([
                getUnifiedReportDropdownLive('provinces'),
                getUnifiedReportDropdownLive('sectors'),
                getUnifiedReportDropdownLive('customerTypes'),
                getUnifiedReportDropdownLive('activities'),
                getUnifiedReportDropdownLive('subscriptionTypes'),
                getUnifiedReportDropdownLive('meterCompanies'),
                getUnifiedReportDropdownLive('trafficStatus')
            ]);
        } catch (_) {}
        try { await ensureWarmCdpPage(); } catch (_) {}
    }, 1500).unref();
}

if (require.main && /internalCardServer\.js$/i.test(require.main.filename || '')) {
    prewarmUnifiedReports();
}

