/**
 * Internal Card Server - منظومة العدادات 2025
 * خادم محلي مدمج يعمل تلقائياً داخل التطبيق على المنفذ 5002
 * يعمل كجسر للقارئ المحلي، بينما تُجلب بيانات كارت التحكم وتُعتمد من المنظومة.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const nativeEngine = require('./nativeCardEngine');

const _meedcoScopeUsersMem = new Map();
const _meedcoCentralUsersMem = new Map();
const MEEDCO_USERS_SCOPE_TTL_MS = 60 * 60 * 1000;
const MEEDCO_CENTRAL_USERS_TTL_MS = 6 * 60 * 60 * 1000;
const MEEDCO_USERS_CACHE_VERSION = 3;

function normalizeMeedcoOrgText(str = '') {
    return String(str || '')
        .replace(/^\d+\s*-->\s*/g, '')
        .replace(/[أإآ]/g, 'ا')
        .replace(/ى/g, 'ي')
        .replace(/ة/g, 'ه')
        .replace(/\s+/g, ' ')
        .trim();
}

function stripOrgStopWords(norm = '') {
    return norm
        .replace(/\b(قطاع|هندسه|كهرباء|فرع|اداره|توزيع|عامه|فرعيه|مركز شحن|الاداره العامه لهندسات|الاداره العامه)\b/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function getOrgTokens(str = '') {
    const core = stripOrgStopWords(normalizeMeedcoOrgText(str));
    return core ? core.split(' ').filter(t => t.length > 1) : [];
}

function orgNamesMatch(a = '', b = '') {
    const tA = getOrgTokens(a);
    const tB = getOrgTokens(b);
    if (tA.length === 0 || tB.length === 0) return false;
    const exactOrder = tA.join(' ') === tB.join(' ');
    if (exactOrder) return true;
    const setB = new Set(tB);
    const allAInB = tA.every(t => setB.has(t));
    const setA = new Set(tA);
    const allBInA = tB.every(t => setA.has(t));
    return allAInB || allBInA;
}

function readMeedcoHierarchyCache() {
    try {
        const p = path.join(__dirname, 'meedco_hierarchy_cache.json');
        if (fs.existsSync(p)) {
            return JSON.parse(fs.readFileSync(p, 'utf8'));
        }
    } catch (_) {}
    return null;
}

function findExactOrSubsetOrgMatches(items = [], query = '') {
    const qTokens = getOrgTokens(query);
    if (qTokens.length === 0) return [];
    const qExact = qTokens.join(' ');
    const exactMatches = items.filter(item => getOrgTokens(item.name).join(' ') === qExact);
    if (exactMatches.length > 0) return exactMatches;
    return items.filter(item => orgNamesMatch(item.name, query));
}

function resolveMeedcoHierarchyScope(params = {}) {
    const hc = readMeedcoHierarchyCache();
    const sectors = Array.isArray(hc?.sectors) ? hc.sectors : [];
    const pubs = Object.values(hc?.pubAdminById || {});
    const subs = Object.values(hc?.subAdminById || {});

    let sectorId = params.sectorId || '';
    if (!sectorId && params.sectorName && params.sectorName !== 'all' && params.sectorName !== 'الكل') {
        const matchedSec = findExactOrSubsetOrgMatches(sectors, params.sectorName)[0];
        if (matchedSec) sectorId = matchedSec.id;
    }

    const sectorSubs = sectorId ? subs.filter(s => s.sectorId === sectorId) : subs;
    const sectorPubs = sectorId ? pubs.filter(p => p.sectorId === sectorId) : pubs;

    let publicAdminIds = params.publicAdminId ? [params.publicAdminId] : [];
    let subAdminIds = params.subAdminId ? [params.subAdminId] : [];

    const branchQuery = params.subAdminName && params.subAdminName !== 'all' ? params.subAdminName : '';
    const genQuery = params.generalAdmin && params.generalAdmin !== 'all' ? params.generalAdmin : '';

    if (subAdminIds.length === 0 && branchQuery) {
        const matchedSubs = findExactOrSubsetOrgMatches(sectorSubs, branchQuery);
        if (matchedSubs.length > 0) {
            subAdminIds = matchedSubs.map(s => s.id);
            if (publicAdminIds.length === 0) {
                publicAdminIds = Array.from(new Set(matchedSubs.map(s => s.publicAdminId).filter(Boolean)));
            }
        }
    }

    if (publicAdminIds.length === 0 && (branchQuery || genQuery)) {
        const q = branchQuery || genQuery;
        const matchedPubs = findExactOrSubsetOrgMatches(sectorPubs, q);
        if (matchedPubs.length > 0) {
            publicAdminIds = matchedPubs.map(p => p.id);
        }
    }

    const branchesInSector = Array.from(new Map(
        sectorSubs
            .filter(s => !String(s.name || '').includes('المتابعه التجاريه'))
            .map(s => {
                const cleanName = String(s.name || '').replace(/^\d+\s*-->\s*/g, '').replace(/\s+/g, ' ').trim();
                return [cleanName, { id: s.id, publicAdminId: s.publicAdminId, sectorId: s.sectorId, rawName: s.name, name: cleanName }];
            })
    ).values());

    return {
        sectorId: sectorId || null,
        publicAdminIds,
        subAdminIds,
        branchesInSector
    };
}

async function getCentralSharedUserIdsForSector(sectorId, forceSync = false) {
    if (!sectorId) return new Set();
    const reportsCacheDir = path.join(__dirname, 'reports_cache');
    const centralCacheFile = path.join(reportsCacheDir, `meedco_central_users_v3_${sectorId.replace(/[^a-zA-Z0-9_-]/g, '')}.json`);

    if (!forceSync) {
        const mem = _meedcoCentralUsersMem.get(sectorId);
        if (mem && (Date.now() - mem.ts) <= MEEDCO_CENTRAL_USERS_TTL_MS) {
            return mem.ids;
        }
        if (fs.existsSync(centralCacheFile)) {
            try {
                const disk = JSON.parse(fs.readFileSync(centralCacheFile, 'utf8'));
                if (disk && Array.isArray(disk.ids) && (Date.now() - (disk.ts || 0)) <= MEEDCO_CENTRAL_USERS_TTL_MS) {
                    const idSet = new Set(disk.ids);
                    _meedcoCentralUsersMem.set(sectorId, { ts: disk.ts, ids: idSet });
                    return idSet;
                }
            } catch (_) {}
        }
    }

    const hc = readMeedcoHierarchyCache();
    const probeSubs = Object.values(hc?.subAdminById || {})
        .filter(s => s.sectorId === sectorId && !String(s.name || '').includes('المتابعه التجاريه'));
    if (probeSubs.length < 2) return new Set();

    const unifiedClient = require('./unifiedCardClient');
    const counts = new Map();
    await Promise.all(probeSubs.map(async (sb) => {
        try {
            const resp = await unifiedClient.apiMeedcoReportRequest('/Users/GetUsersListWithFilterDropDown', 'POST', {
                pageSize: 9999,
                pageNumber: 1,
                searchCriteria: '',
                filter: {
                    searchCriteria: '',
                    sectorIds: [sectorId],
                    publicAdministrationIds: sb.publicAdminId ? [sb.publicAdminId] : [],
                    subAdministrationIds: [sb.id]
                }
            }, { timeoutMs: 12000 });
            const arr = Array.isArray(resp?.data) ? resp.data : (resp?.data?.data || []);
            const seenInBranch = new Set();
            arr.forEach(u => {
                if (u?.id && !seenInBranch.has(u.id)) {
                    seenInBranch.add(u.id);
                    counts.set(u.id, (counts.get(u.id) || 0) + 1);
                }
            });
        } catch (_) {}
    }));

    const sharedIds = new Set();
    for (const [id, c] of counts.entries()) {
        if (c >= 2) sharedIds.add(id);
    }

    const ts = Date.now();
    _meedcoCentralUsersMem.set(sectorId, { ts, ids: sharedIds });
    try {
        if (!fs.existsSync(reportsCacheDir)) fs.mkdirSync(reportsCacheDir, { recursive: true });
        fs.writeFileSync(centralCacheFile, JSON.stringify({ sectorId, ts, ids: Array.from(sharedIds) }, null, 2), 'utf8');
    } catch (_) {}

    return sharedIds;
}

const _meedcoScopeRefreshInFlight = new Map();

function _withSoftTimeout(promise, ms, fallbackVal) {
    return new Promise((resolve) => {
        let done = false;
        const t = setTimeout(() => {
            if (!done) { done = true; resolve(fallbackVal); }
        }, ms);
        Promise.resolve(promise).then((v) => {
            if (!done) { done = true; clearTimeout(t); resolve(v); }
        }).catch(() => {
            if (!done) { done = true; clearTimeout(t); resolve(fallbackVal); }
        });
    });
}

async function _fetchMeedcoUsersForScopeLive({ sectorIds = [], publicAdminIds = [], subAdminIds = [], forceSync = false, cacheToMain = false, scopeKey, scopeCacheFile }) {
    const sIds = (sectorIds || []).filter(Boolean);
    const pIds = (publicAdminIds || []).filter(Boolean);
    const bIds = (subAdminIds || []).filter(Boolean);
    const unifiedClient = require('./unifiedCardClient');
    const reportSync = require('./reportSyncService');
    const payload = {
        pageSize: 9999,
        pageNumber: 1,
        searchCriteria: '',
        filter: {
            searchCriteria: '',
            sectorIds: sIds,
            publicAdministrationIds: pIds,
            subAdministrationIds: bIds
        }
    };

    const isSpecificBranch = bIds.length > 0 && sIds.length > 0;
    const [liveUsers, centralIds, activeCashiers] = await Promise.all([
        unifiedClient.apiMeedcoReportRequest('/Users/GetUsersListWithFilterDropDown', 'POST', payload, { timeoutMs: 5000 })
            .then(apiResp => {
                const parsed = apiResp?.data;
                return Array.isArray(parsed) ? parsed : (parsed?.data || []);
            })
            .catch(() => []),
        isSpecificBranch
            ? _withSoftTimeout(getCentralSharedUserIdsForSector(sIds[0], forceSync), 3500, new Set())
            : Promise.resolve(new Set()),
        (sIds.length > 0 || pIds.length > 0 || bIds.length > 0)
            ? _withSoftTimeout(reportSync.fetchActiveMeedcoCashiersForScope({ sectorIds: sIds, publicAdminIds: pIds, subAdminIds: bIds, daysBack: 5 }), 3500, [])
            : Promise.resolve([])
    ]);

    const activeCashierNormSet = new Set((activeCashiers || []).map(n => normalizeMeedcoOrgText(n)).filter(Boolean));
    const branchCodeMatch = (() => {
        if (!isSpecificBranch) return '';
        const hc = readMeedcoHierarchyCache();
        const rawName = hc?.subAdminById?.[bIds[0]]?.name || '';
        const m = String(rawName).match(/^(\d+)\s*-->/);
        return m ? m[1] : '';
    })();

    const mergedByNorm = new Map();
    const addCleanUser = (u) => {
        const cleanName = String(u?.name || '').trim().replace(/\s+/g, ' ');
        const normKey = normalizeMeedcoOrgText(cleanName);
        if (!normKey) return;
        const existing = mergedByNorm.get(normKey);
        if (!existing || (u.id && !String(u.id).startsWith('sales-') && (!existing.id || String(existing.id).startsWith('sales-')))) {
            mergedByNorm.set(normKey, {
                id: u.id || ('sales-' + cleanName),
                name: cleanName,
                source: u.source || 'MEEDCO'
            });
        }
    };

    // 1. المحصلون الفعليون بالفرع من تقرير المبيعات (مضمون انتماؤهم للفرع بنسبة 100%)
    (activeCashiers || []).forEach(cName => {
        addCleanUser({ id: 'sales-' + cName, name: cName, source: 'MEEDCO' });
    });

    // 2. مستخدمو القائمة المنسدلة للفرع مع استبعاد المستخدمين المركزيين المشتركين بين عدة فروع
    (liveUsers || []).forEach(u => {
        const cleanName = String(u?.name || '').trim().replace(/\s+/g, ' ');
        const normKey = normalizeMeedcoOrgText(cleanName);
        if (!normKey) return;
        const isActiveInBranch = activeCashierNormSet.has(normKey);
        if (isSpecificBranch && !isActiveInBranch) {
            if (u?.id && centralIds.has(u.id)) return;
            if (/(مركزيه|مركزية|المعمل المركزي|الديوان العام|رئيس القطاع|قطاع التفتيش|قطاع النظم)/.test(normKey)) return;
            const explicitCodes = cleanName.match(/\b5\d{2}\b/g);
            if (explicitCodes && branchCodeMatch && !explicitCodes.includes(branchCodeMatch)) return;
        }
        addCleanUser({ id: u.id, name: cleanName, source: 'MEEDCO' });
    });

    const cleanUsers = Array.from(mergedByNorm.values()).sort((a, b) => a.name.localeCompare(b.name, 'ar'));

    if (cleanUsers.length > 0) {
        const ts = Date.now();
        _meedcoScopeUsersMem.set(scopeKey, { ts, users: cleanUsers });
        try {
            fs.writeFileSync(scopeCacheFile, JSON.stringify({ cacheVersion: MEEDCO_USERS_CACHE_VERSION, scopeKey, ts, users: cleanUsers }, null, 2), 'utf8');
        } catch (_) {}
        if (cacheToMain) {
            try {
                fs.writeFileSync(path.join(__dirname, 'meedco_users_cache.json'), JSON.stringify(cleanUsers, null, 2), 'utf8');
                fs.writeFileSync(path.join(__dirname, 'meedco_users_cache_meta.json'), JSON.stringify({ cacheVersion: MEEDCO_USERS_CACHE_VERSION, scopeKey, updatedAt: new Date(ts).toISOString() }, null, 2), 'utf8');
            } catch (_) {}
        }
        return { scopeKey, users: cleanUsers, fromCache: false };
    }

    if (fs.existsSync(scopeCacheFile)) {
        try {
            const disk = JSON.parse(fs.readFileSync(scopeCacheFile, 'utf8'));
            if (disk && disk.cacheVersion === MEEDCO_USERS_CACHE_VERSION && Array.isArray(disk.users)) {
                return { scopeKey, users: disk.users, fromCache: true };
            }
        } catch (_) {}
    }

    return { scopeKey, users: [], fromCache: true };
}

async function fetchMeedcoUsersForScope({ sectorIds = [], publicAdminIds = [], subAdminIds = [], forceSync = false, cacheToMain = false } = {}) {
    const sIds = (sectorIds || []).filter(Boolean);
    const pIds = (publicAdminIds || []).filter(Boolean);
    const bIds = (subAdminIds || []).filter(Boolean);
    const scopeKey = `${sIds.join(',') || 'all'}__${pIds.join(',') || 'all'}__${bIds.join(',') || 'all'}`;
    const reportsCacheDir = path.join(__dirname, 'reports_cache');
    if (!fs.existsSync(reportsCacheDir)) {
        try { fs.mkdirSync(reportsCacheDir, { recursive: true }); } catch (_) {}
    }
    const scopeCacheFile = path.join(reportsCacheDir, `meedco_users_scope_v3_${Buffer.from(scopeKey).toString('base64url').slice(0, 64)}.json`);

    if (!forceSync) {
        const mem = _meedcoScopeUsersMem.get(scopeKey);
        if (mem && Array.isArray(mem.users) && mem.users.length > 0) {
            if ((Date.now() - mem.ts) > MEEDCO_USERS_SCOPE_TTL_MS && !_meedcoScopeRefreshInFlight.has(scopeKey)) {
                const bg = _fetchMeedcoUsersForScopeLive({ sectorIds: sIds, publicAdminIds: pIds, subAdminIds: bIds, forceSync: false, cacheToMain, scopeKey, scopeCacheFile })
                    .finally(() => _meedcoScopeRefreshInFlight.delete(scopeKey));
                _meedcoScopeRefreshInFlight.set(scopeKey, bg);
            }
            return { scopeKey, users: mem.users, fromCache: true };
        }
        if (fs.existsSync(scopeCacheFile)) {
            try {
                const disk = JSON.parse(fs.readFileSync(scopeCacheFile, 'utf8'));
                if (disk && disk.cacheVersion === MEEDCO_USERS_CACHE_VERSION && Array.isArray(disk.users) && disk.users.length > 0) {
                    _meedcoScopeUsersMem.set(scopeKey, { ts: disk.ts || 0, users: disk.users });
                    if ((Date.now() - (disk.ts || 0)) > MEEDCO_USERS_SCOPE_TTL_MS && !_meedcoScopeRefreshInFlight.has(scopeKey)) {
                        const bg = _fetchMeedcoUsersForScopeLive({ sectorIds: sIds, publicAdminIds: pIds, subAdminIds: bIds, forceSync: false, cacheToMain, scopeKey, scopeCacheFile })
                            .finally(() => _meedcoScopeRefreshInFlight.delete(scopeKey));
                        _meedcoScopeRefreshInFlight.set(scopeKey, bg);
                    }
                    return { scopeKey, users: disk.users, fromCache: true };
                }
            } catch (_) {}
        }
    }

    if (_meedcoScopeRefreshInFlight.has(scopeKey)) {
        return _meedcoScopeRefreshInFlight.get(scopeKey);
    }
    const reqPromise = _fetchMeedcoUsersForScopeLive({ sectorIds: sIds, publicAdminIds: pIds, subAdminIds: bIds, forceSync, cacheToMain, scopeKey, scopeCacheFile })
        .finally(() => _meedcoScopeRefreshInFlight.delete(scopeKey));
    _meedcoScopeRefreshInFlight.set(scopeKey, reqPromise);
    return reqPromise;
}

function _zipCrc32(buf) {
    if (typeof zlib.crc32 === 'function') return zlib.crc32(buf) >>> 0;
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        c ^= buf[i];
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    return (c ^ 0xffffffff) >>> 0;
}

function _buildStoredZip(entries) {
    const locals = [];
    const centrals = [];
    let offset = 0;
    for (const ent of entries) {
        const nameBuf = Buffer.from(ent.name, 'utf8');
        const dataBuf = Buffer.isBuffer(ent.data) ? ent.data : Buffer.from(String(ent.data), 'utf8');
        const crc = _zipCrc32(dataBuf);
        const lh = Buffer.alloc(30);
        lh.writeUInt32LE(0x04034b50, 0);
        lh.writeUInt16LE(20, 4);
        lh.writeUInt16LE(0, 8);
        lh.writeUInt32LE(crc, 14);
        lh.writeUInt32LE(dataBuf.length, 18);
        lh.writeUInt32LE(dataBuf.length, 22);
        lh.writeUInt16LE(nameBuf.length, 26);
        locals.push(lh, nameBuf, dataBuf);

        const ch = Buffer.alloc(46);
        ch.writeUInt32LE(0x02014b50, 0);
        ch.writeUInt16LE(20, 4);
        ch.writeUInt16LE(20, 6);
        ch.writeUInt16LE(0, 10);
        ch.writeUInt32LE(crc, 16);
        ch.writeUInt32LE(dataBuf.length, 20);
        ch.writeUInt32LE(dataBuf.length, 24);
        ch.writeUInt16LE(nameBuf.length, 28);
        ch.writeUInt32LE(offset, 42);
        centrals.push(ch, nameBuf);

        offset += 30 + nameBuf.length + dataBuf.length;
    }
    const cdBuf = Buffer.concat(centrals);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, cdBuf, eocd]);
}

function _buildMeterTemplateXlsx() {
    const contentTypes = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
        '</Types>';
    const rootRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
        '</Relationships>';
    const workbook = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        '<sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>';
    const wbRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
        '</Relationships>';
    const sheet1 = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
        '<row r="1"><c r="A1" t="inlineStr"><is><t>meter_number</t></is></c></row>' +
        '</sheetData></worksheet>';
    return _buildStoredZip([
        { name: '[Content_Types].xml', data: contentTypes },
        { name: '_rels/.rels', data: rootRels },
        { name: 'xl/workbook.xml', data: workbook },
        { name: 'xl/_rels/workbook.xml.rels', data: wbRels },
        { name: 'xl/worksheets/sheet1.xml', data: sheet1 }
    ]);
}

function _readZipEntries(buf) {
    const out = {};
    let eocdOff = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) {
        if (buf.readUInt32LE(i) === 0x06054b50) { eocdOff = i; break; }
    }
    if (eocdOff < 0) return out;
    const cdSize = buf.readUInt32LE(eocdOff + 12);
    const cdOffset = buf.readUInt32LE(eocdOff + 16);
    let pos = cdOffset;
    while (pos < cdOffset + cdSize && pos + 46 <= buf.length) {
        if (buf.readUInt32LE(pos) !== 0x02014b50) break;
        const method = buf.readUInt16LE(pos + 10);
        const compSize = buf.readUInt32LE(pos + 20);
        const nameLen = buf.readUInt16LE(pos + 28);
        const extraLen = buf.readUInt16LE(pos + 30);
        const commentLen = buf.readUInt16LE(pos + 32);
        const lhOff = buf.readUInt32LE(pos + 42);
        const name = buf.slice(pos + 46, pos + 46 + nameLen).toString('utf8');
        if (lhOff + 30 <= buf.length && buf.readUInt32LE(lhOff) === 0x04034b50) {
            const lhNameLen = buf.readUInt16LE(lhOff + 26);
            const lhExtraLen = buf.readUInt16LE(lhOff + 28);
            const dataStart = lhOff + 30 + lhNameLen + lhExtraLen;
            const rawSlice = buf.slice(dataStart, dataStart + compSize);
            try {
                out[name] = method === 8 ? zlib.inflateRawSync(rawSlice) : rawSlice;
            } catch (_) {}
        }
        pos += 46 + nameLen + extraLen + commentLen;
    }
    return out;
}

function _parseMeterNumbersFile(fileName, base64Data) {
    const buf = Buffer.from(String(base64Data || ''), 'base64');
    const lower = String(fileName || '').toLowerCase();
    if (lower.endsWith('.csv') || lower.endsWith('.txt')) {
        const text = buf.toString('utf8').replace(/^\uFEFF/, '');
        const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        if (lines.length === 0) return { success: false, message: 'الملف فارغ' };
        const headerCols = lines[0].split(/[,\t;]/).map(c => c.trim().replace(/^"|"$/g, ''));
        const colIdx = headerCols.findIndex(c => c === 'meter_number');
        if (colIdx < 0) return { success: false, message: 'تمبلت غير صحيحة (يجب وجود عمود meter_number)' };
        const nums = lines.slice(1).map(l => {
            const cols = l.split(/[,\t;]/).map(c => c.trim().replace(/^"|"$/g, ''));
            return cols[colIdx] ?? '';
        });
        return { success: true, numbers: nums };
    }
    const entries = _readZipEntries(buf);
    const sheetKey = Object.keys(entries).find(k => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k));
    if (!sheetKey || !entries[sheetKey]) {
        return { success: false, message: 'تعذر قراءة ملف الإكسل — يرجى استخدام قالب .xlsx أو .csv' };
    }
    const shared = [];
    if (entries['xl/sharedStrings.xml']) {
        const ssXml = entries['xl/sharedStrings.xml'].toString('utf8');
        const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
        let sm;
        while ((sm = siRe.exec(ssXml)) !== null) {
            const parts = [];
            const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
            let tm;
            while ((tm = tRe.exec(sm[1])) !== null) parts.push(tm[1]);
            shared.push(parts.join('').trim());
        }
    }
    const sheetXml = entries[sheetKey].toString('utf8');
    const rows = [];
    const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
    let rm;
    while ((rm = rowRe.exec(sheetXml)) !== null) {
        const rowCells = {};
        const cRe = /<c\b([^>]*)>([\s\S]*?)<\/c>/g;
        let cm;
        while ((cm = cRe.exec(rm[1])) !== null) {
            const attrs = cm[1];
            const inner = cm[2];
            const refM = /\br="([A-Z]+)\d+"/.exec(attrs);
            const col = refM ? refM[1] : 'A';
            const typeM = /\bt="([^"]+)"/.exec(attrs);
            const cType = typeM ? typeM[1] : '';
            let val = '';
            if (cType === 'inlineStr') {
                const it = /<t\b[^>]*>([\s\S]*?)<\/t>/.exec(inner);
                val = it ? it[1] : '';
            } else {
                const vm = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner);
                val = vm ? vm[1] : '';
                if (cType === 's') val = shared[Number(val)] ?? '';
            }
            rowCells[col] = String(val).trim();
        }
        if (Object.keys(rowCells).length > 0) rows.push(rowCells);
    }
    if (rows.length === 0) return { success: false, message: 'الملف فارغ' };
    const headerRow = rows[0];
    const targetCol = Object.keys(headerRow).find(col => headerRow[col] === 'meter_number');
    if (!targetCol) return { success: false, message: 'تمبلت غير صحيحة (يجب وجود عمود meter_number)' };
    const numbers = rows.slice(1).map(r => r[targetCol] ?? '').filter(v => v !== '');
    return { success: true, numbers };
}

const debtsStorePath = path.join(__dirname, 'debts_store.json');

function getDebtsStore() {
    try {
        if (fs.existsSync(debtsStorePath)) {
            return JSON.parse(fs.readFileSync(debtsStorePath, 'utf8'));
        }
    } catch (e) {}
    return { debts: [], debtTypes: [], fees: [], cleaningExceptions: [], peakDebtSettings: {} };
}

function saveDebtsStore(data) {
    try {
        fs.writeFileSync(debtsStorePath, JSON.stringify(data, null, 2), 'utf8');
    } catch (e) {}
}

function startInternalServer(port = 5002) {
    const server = http.createServer(async (req, res) => {
        // CORS Headers
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-App-Session-Id');
        res.setHeader('Content-Type', 'application/json; charset=utf-8');

        if (req.method === 'OPTIONS') {
            res.writeHead(204);
            res.end();
            return;
        }

        const url = new URL(req.url, `http://127.0.0.1:${port}`);
        const pathname = url.pathname;
        const clientSessionId = String(req.headers['x-app-session-id'] || url.searchParams.get('appSessionId') || 'default');
        const unifiedSessionRunner = require('./unifiedCardClient');

        const getBody = () => new Promise((resolve) => {
            let body = '';
            req.on('data', chunk => body += chunk);
            req.on('end', () => {
                try {
                    resolve(JSON.parse(body || '{}'));
                } catch (e) {
                    resolve({});
                }
            });
        });

        await unifiedSessionRunner.runWithClientSession(clientSessionId, async () => {
        try {
            // 1. Status
            if (pathname === '/api/status' || pathname === '/') {
                res.writeHead(200);
                res.end(JSON.stringify({ success: true, message: 'Internal Standalone Card Engine is active', port }));
                return;
            }

            // 2. Read Customer Smart Card (Charging / Search Mode)
            if (pathname === '/api/customer-card/read' || pathname === '/api/read-customer-card') {
                const body = req.method === 'POST' ? await getBody() : {};
                const mode = url.searchParams.get('mode') || body.mode || undefined;
                const inqParam = url.searchParams.get('inquiry');
                const isCustomerInquiry = inqParam != null ? (inqParam === '1' || inqParam === 'true') : Boolean(body.isCustomerInquiry);
                const vendorCode = url.searchParams.get('vendorCode') || body.vendorCode || undefined;
                const result = await nativeEngine.readCustomerCard({ mode, isCustomerInquiry, vendorCode });
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            // 3. Write Charge to Customer Smart Card
            if (pathname === '/api/customer-card/write' || pathname === '/api/write-customer-card') {
                const body = await getBody();
                const result = await nativeEngine.writeCustomerCard(body);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            // 4. Clear Smart Card (حذف بيانات الكارت)
            if (pathname === '/api/customer-card/clear' || pathname === '/api/clear-smart-card') {
                const body = await getBody();
                const result = await nativeEngine.clearSmartCard(body);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            // 5. Replacement without charge (كارت بديل بدون شحن)
            if (pathname === '/api/customer-card/replacement-no-charge' || pathname === '/api/customer-card/replace-without-charge' || pathname === '/api/issue-replacement-without-charge') {
                const body = await getBody();
                const result = await nativeEngine.issueReplacementWithoutCharge(body);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            // 6. Replacement with charge (كارت بديل بشحن)
            if (pathname === '/api/customer-card/replacement-with-charge' || pathname === '/api/customer-card/replace-with-charge' || pathname === '/api/issue-replacement-with-charge') {
                const body = await getBody();
                const result = await nativeEngine.issueReplacementWithCharge(body);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            // 6.1 Fast UCS Card Detect (قراءة نوع الكارت والجيل والشركة من القارئ)
            if (pathname === '/api/ucs/detect-card' || pathname === '/api/customer-card/detect') {
                const result = await nativeEngine.detectSmartCard();
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            // 6.2 MEEDCO Setting (e.g. NewCardPrice)
            if (pathname === '/api/settings/new-card-price') {
                const result = await nativeEngine.getSettingByKey('NewCardPrice');
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            // 7. Customer Charging Details
            if (pathname.startsWith('/api/customer-charging/details/') || pathname.startsWith('/api/customer-charging-details')) {
                const custId = decodeURIComponent(pathname.split('/').pop().split('?')[0]);
                const result = await nativeEngine.getCustomerChargingDetails(custId);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            
            // 7.2 Customer Meter Movements (حركات عداد - المنظومة الموحدة مثرّاة بوصف المكان والرسوم والمطلوب)
            if (pathname === '/api/customer/movements' || pathname === '/api/customer-meter-movements') {
                const term = url.searchParams.get('term') || url.searchParams.get('code') || url.searchParams.get('customerId') || url.searchParams.get('q');
                const body = await getBody();
                const searchTerm = term || body.term || body.code || body.customerId || body.q;
                const result = await nativeEngine.getCustomerMeterMovements(searchTerm);

                if (result && result.success && result.data && result.data.id && /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(String(result.data.id))) {
                    try {
                        const unifiedClient = require('./unifiedCardClient');
                        if (unifiedClient && typeof unifiedClient.getAccountStatementLive === 'function') {
                            const stmt = await unifiedClient.getAccountStatementLive(result.data.id);
                            if (stmt && stmt.success && stmt.data) {
                                const cr = stmt.data.meterData?.customerReadData || {};
                                const pd = stmt.data.paymentData || {};
                                const txs = Array.isArray(pd.financialTransactions) ? pd.financialTransactions : [];
                                const totalRemDebts = Array.isArray(pd.customerDebitsDatas)
                                    ? pd.customerDebitsDatas.reduce((s, d) => s + Number(d.remainAmount || 0), 0)
                                    : 0;

                                const txByNo = new Map();
                                txs.forEach(t => {
                                    const k = String(t.chargeNumber || '').trim();
                                    if (k) txByNo.set(k, t);
                                });

                                const cleanS = (v) => (v !== null && v !== undefined && String(v).trim() !== '') ? String(v).trim() : null;
                                if (cleanS(cr.placeDescription)) {
                                    result.data.placeDescription = cleanS(cr.placeDescription);
                                    result.data.placeDescriptionName = cleanS(cr.placeDescription);
                                }
                                if (cleanS(cr.meterId)) result.data.meterModel = cleanS(cr.meterId);
                                if (cleanS(cr.customerType)) result.data.customerTypeName = cleanS(cr.customerType);
                                if (cleanS(cr.accountNumber) && !result.data.accountNumberCustomerFormatted) {
                                    result.data.accountNumberCustomerFormatted = cleanS(cr.accountNumber);
                                }
                                if (cleanS(cr.unitNationalId)) result.data.unitNationalId = cleanS(cr.unitNationalId);
                                result.data.remainingDebts = totalRemDebts;

                                if (Array.isArray(result.data.meterMoves)) {
                                    result.data.meterMoves = result.data.meterMoves.map(m => {
                                        const rec = String(m.recieptNumber || '').trim();
                                        const tx = rec ? txByNo.get(rec) : null;
                                        if (!tx) return { ...m, debtsRemaining: totalRemDebts };
                                        return {
                                            ...m,
                                            fees: Number(tx.fees ?? 0),
                                            debit: Number(tx.debit ?? 0),
                                            credit: Number(tx.credit ?? 0),
                                            abuse: Number(tx.abuse ?? 0),
                                            netCharge: Number(tx.netCharge ?? m.chargeValue ?? 0),
                                            price: Number(tx.price ?? m.chargeValue ?? 0),
                                            debtsRemaining: totalRemDebts
                                        };
                                    });
                                }
                            }
                        }
                    } catch (enrichErr) {
                        console.warn('Movements enrich notice:', enrichErr.message);
                    }
                }

                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            // 7.2.1 Customer Full Account Statement (كشف حساب مشترك - المنظومة الموحدة AccountStatement 1:1)
            if (pathname === '/api/customer/account-statement') {
                const term = url.searchParams.get('term') || url.searchParams.get('code') || url.searchParams.get('customerId') || url.searchParams.get('q');
                const body = await getBody();
                const searchTerm = term || body.term || body.code || body.customerId || body.q;

                try {
                    const unifiedClient = require('./unifiedCardClient');
                    const cleanStr = (v, fallback = '-') => {
                        if (v === null || v === undefined) return fallback;
                        const s = String(v).trim();
                        return s !== '' ? s : fallback;
                    };

                    // 1. الاستدعاء الرسمي المباشر من المنظومة: GET /Customer/AccountStatement/{id}
                    if (unifiedClient && typeof unifiedClient.getAccountStatementLive === 'function') {
                        const liveStmt = await unifiedClient.getAccountStatementLive(searchTerm);
                        if (liveStmt && liveStmt.success && liveStmt.data) {
                            const md = liveStmt.data.meterData || {};
                            const pd = liveStmt.data.paymentData || {};
                            const cr = md.customerReadData || {};
                            const mm = md.meterMainData || {};
                            const cc = md.customerCharge || {};
                            const ft = Array.isArray(pd.financialTransactions) ? pd.financialTransactions : [];

                            const compatMoves = ft.map((t, idx) => ({
                                id: t.chargeNumber || (idx + 1),
                                meterNumber: cleanStr(cr.meterNumber || cr.codeNumber, searchTerm),
                                changeType: cleanStr(t.chargeType, 'شحن كارت'),
                                chargeValue: Number(t.price ?? t.netCharge ?? 0),
                                netCharge: Number(t.netCharge ?? 0),
                                fees: Number(t.fees ?? 0),
                                debit: Number(t.debit ?? 0),
                                credit: Number(t.credit ?? 0),
                                abuse: Number(t.abuse ?? 0),
                                recieptNumber: cleanStr(t.chargeNumber),
                                moveDate: cleanStr(t.chargeDate),
                                rechargeCenterCode: cleanStr(t.rechargeCenter, cr.subAdministrationName || '-'),
                                changerName: cleanStr(t.userName),
                                status: cleanStr(t.chargeStatus, 'ناجح'),
                                isCharging: true
                            }));

                            const unifiedCustomer = {
                                id: liveStmt.customerId,
                                code: cleanStr(cr.code, searchTerm),
                                name: cleanStr(cr.name),
                                address: cleanStr(cr.address),
                                oldCode: cleanStr(cr.oldCode),
                                codeNumber: cleanStr(cr.codeNumber),
                                meterNumber: cleanStr(cr.meterNumber || cr.codeNumber, searchTerm),
                                unitNationalId: cleanStr(cr.unitNationalId),
                                publicAdministrationName: cleanStr(cr.publicAdministrationName),
                                subAdministrationName: cleanStr(cr.subAdministrationName),
                                activityName: cleanStr(cr.activityName),
                                accountNumberReferenceCustomer: cleanStr(cr.accountNumber),
                                initialCapacity: cr.initialCapacityAmpire ?? null,
                                initialCapacityAndMethod: cr.initialCapacityAmpire != null ? `${cr.initialCapacityAmpire} أمبير` : '-',
                                meterCompanyName: cleanStr(cr.meterCompanyName),
                                meterModel: cleanStr(cr.meterId),
                                meterSingleOrTripple: cleanStr(cr.singleOrTipple),
                                placeDescriptionName: cleanStr(cr.placeDescription),
                                subscriptionType: cleanStr(cr.subscriptionType),
                                customerTypeName: cleanStr(cr.customerType),
                                phoneNumber: cleanStr(cr.phoneNumber),
                                installationDate: cleanStr(cr.installationDate),
                                installationTechnicianName: cleanStr(cr.techName),
                                codyName: cleanStr(cr.codyName),
                                cardId: cleanStr(cr.cardId),
                                lastReadDate: cleanStr(mm.meterDate, ''),
                                currentBalance: mm.cashBalance ?? null,
                                chargeSequence: cc.chargeNumber ?? null,
                                totalCharges: cc.balanceAfterCharge ?? compatMoves.reduce((s, m) => s + Number(m.chargeValue || 0), 0),
                                movesCount: compatMoves.length,
                                meterMoves: compatMoves,
                                meterData: md,
                                paymentData: pd
                            };

                            res.writeHead(200);
                            res.end(JSON.stringify({
                                success: true,
                                source: 'meedco_account_statement',
                                customerId: liveStmt.customerId,
                                meterData: md,
                                paymentData: pd,
                                data: unifiedCustomer
                            }));
                            return;
                        }
                    }

                    // 2. مسار احتياطي من الحركات وتفاصيل الشحن عند تعذر AccountStatement المباشر
                    const [movRes, chgRes] = await Promise.allSettled([
                        nativeEngine.getCustomerMeterMovements(searchTerm),
                        nativeEngine.getCustomerChargingDetails(searchTerm)
                    ]);

                    const movData = movRes.status === 'fulfilled' && movRes.value?.success ? (movRes.value.data || movRes.value.customer) : null;
                    const chgData = chgRes.status === 'fulfilled' && chgRes.value?.success ? chgRes.value : null;
                    const chgCustomer = chgData?.customer || null;

                    if (!movData && !chgCustomer) {
                        res.writeHead(200);
                        res.end(JSON.stringify({
                            success: false,
                            message: 'لم يتم العثور على بيانات المشترك بالبحث: ' + searchTerm
                        }));
                        return;
                    }

                    const CUSTOMER_TYPE_NAMES = {
                        46: 'أهالي (صغار مشتركين)',
                        47: 'تجاري / استثماري',
                        48: 'حكومي',
                        49: 'كبار مشتركين'
                    };
                    const cTypeId = chgCustomer?.customerTypeId ?? movData?.accountNumberCustomer?.customerType;
                    const resolvedCustomerType = cleanStr(chgCustomer?.customerTypeName, '') || (cTypeId != null ? (CUSTOMER_TYPE_NAMES[Number(cTypeId)] || '-') : '-');
                    let moves = Array.isArray(movData?.meterMoves) ? [...movData.meterMoves] : [];
                    moves.sort((a, b) => (new Date(b.moveDate || 0).getTime() || 0) - (new Date(a.moveDate || 0).getTime() || 0));

                    const fallbackCustomer = {
                        id: chgCustomer?.id || movData?.id || searchTerm,
                        code: cleanStr(chgCustomer?.code || movData?.code, searchTerm),
                        name: cleanStr(chgCustomer?.name || movData?.name),
                        address: cleanStr(chgCustomer?.address || movData?.address),
                        oldCode: cleanStr(chgCustomer?.oldCode || movData?.oldCode),
                        codeNumber: cleanStr(chgCustomer?.codeNumber || movData?.codeNumber),
                        meterNumber: cleanStr(chgCustomer?.meterNumber || movData?.meterNumber || movData?.codeNumber, searchTerm),
                        unitNationalId: cleanStr(chgCustomer?.unitNationalId || movData?.unitNationalId),
                        publicAdministrationName: cleanStr(chgCustomer?.publicAdministrationName || movData?.publicAdministrationName),
                        subAdministrationName: cleanStr(chgCustomer?.subAdministrationName || movData?.subAdministrationName),
                        activityName: cleanStr(chgCustomer?.activityName || movData?.activityName),
                        accountNumberReferenceCustomer: cleanStr(chgCustomer?.accountNumberReferenceCustomer || movData?.accountNumberCustomerFormatted),
                        initialCapacity: chgCustomer?.initialCapacity ?? chgCustomer?.permissibleCurrent ?? null,
                        meterCompanyName: cleanStr(chgCustomer?.meterCompanyName),
                        meterModel: cleanStr(chgCustomer?.meterModel || chgCustomer?.meterName),
                        meterSingleOrTripple: cleanStr(chgCustomer?.meterSingleOrTripple),
                        placeDescriptionName: cleanStr(chgCustomer?.placeDescriptionName),
                        subscriptionType: cleanStr(chgCustomer?.subscriptionType),
                        customerTypeName: resolvedCustomerType,
                        phoneNumber: cleanStr(chgCustomer?.phoneNumber),
                        installationDate: cleanStr(chgCustomer?.installationDate),
                        installationTechnicianName: cleanStr(chgCustomer?.installationTechnicianName, ''),
                        codyName: cleanStr(chgCustomer?.codySecondName),
                        lastReadDate: cleanStr(chgCustomer?.lastReadDate, ''),
                        chargeSequence: chgCustomer?.chargeSequence ?? null,
                        totalCharges: movData?.totalCharges ?? chgCustomer?.totalRechargeAmount ?? null,
                        movesCount: moves.length,
                        meterMoves: moves,
                        financials: chgData?.financials || null
                    };

                    res.writeHead(200);
                    res.end(JSON.stringify({
                        success: true,
                        source: 'fallback_movements',
                        customerId: fallbackCustomer.id,
                        data: fallbackCustomer
                    }));
                } catch (err) {
                    res.writeHead(200);
                    res.end(JSON.stringify({
                        success: false,
                        message: err.message
                    }));
                }
                return;
            }

            if (pathname === '/api/customer/charges-by-year') {
                const body = await getBody();
                const customerId = url.searchParams.get('customerId') || url.searchParams.get('id') || body.customerId || body.id;
                const year = url.searchParams.get('year') || body.year || new Date().getFullYear();
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.getCustomerChargesByYearLive(customerId, year);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }


            // 7.2.9 Get Last Charge GUID (GET /Customer/GetLastCharge/{customerId})
            if (pathname === '/api/customer/last-charge') {
                const body = await getBody();
                const customerId = url.searchParams.get('customerId') || url.searchParams.get('id') || body.customerId || body.id;
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.getLastChargeLive(customerId);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            // 7.3 Customer Receipt Payment PDF (إيصال السداد الرسمي 1:1)
            if (pathname === '/api/customer/receipt-pdf' || pathname === '/api/meedco/receipt-pdf') {
                const body = await getBody();
                let chargeId = url.searchParams.get('chargeId') || body.chargeId || url.searchParams.get('id') || body.id || '';
                const customerId = url.searchParams.get('customerId') || body.customerId || '';
                const receiptNoParam = url.searchParams.get('receiptNo') || body.receiptNumber || '';
                const isThermal = (url.searchParams.get('isThermal') === 'true' || url.searchParams.get('thermal') === 'true' || body.isThermal === true || body.isThermalReciept === true);
                const unifiedClient = require('./unifiedCardClient');

                try {
                    const guidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
                    if (!guidRe.test(String(chargeId).trim()) && customerId && unifiedClient && typeof unifiedClient.resolveChargeIdForReceiptLive === 'function') {
                        const resolved = await unifiedClient.resolveChargeIdForReceiptLive({
                            chargeId,
                            customerId,
                            receiptNo: receiptNoParam
                        });
                        if (resolved && resolved.success && resolved.chargeId) {
                            chargeId = resolved.chargeId;
                        }
                    }

                    if (guidRe.test(String(chargeId).trim())) {
                        const result = await nativeEngine.getReceiptPDF(chargeId, isThermal);
                        if (result && result.success && result.buffer) {
                            if (url.searchParams.get('format') === 'json') {
                                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
                                res.end(JSON.stringify({ success: true, base64: result.buffer.toString('base64'), isThermal }));
                                return;
                            }
                            res.writeHead(200, {
                                'Content-Type': 'application/pdf',
                                'Content-Disposition': 'inline; filename="receipt-' + chargeId + (isThermal ? '-thermal' : '-a4') + '.pdf"',
                                'Content-Length': result.buffer.length,
                                'Access-Control-Allow-Origin': '*'
                            });
                            res.end(result.buffer);
                            return;
                        }
                    }
                } catch (e) {}

                // Fallback: Authentic 1:1 MEEDCO printable HTML (only when MEEDCO PDF is unavailable)
                const cleanParam = (k, def = '-') => {
                    const v = url.searchParams.get(k) ?? body[k];
                    if (v === null || v === undefined) return def;
                    const s = String(v).trim();
                    return s !== '' ? s : def;
                };
                const numParam = (k, def = 0) => {
                    const n = Number(url.searchParams.get(k) ?? body[k]);
                    return Number.isFinite(n) ? n : def;
                };

                const receiptNo = cleanParam('receiptNo', chargeId || '-');
                const val = numParam('val', numParam('price', 0));
                const netCharge = numParam('netCharge', val);
                const fees = numParam('fees', 0);
                const debit = numParam('debit', 0);
                const credit = numParam('credit', 0);
                const abuse = numParam('abuse', 0);
                const cleaningFee = numParam('cleaningFee', 0);
                const remainingDebt = numParam('debtsRemaining', 0);
                const meter = cleanParam('meter');
                const name = cleanParam('name');
                const custCode = cleanParam('code');
                const accountRef = cleanParam('accountRef');
                const address = cleanParam('address');
                const activity = cleanParam('activity');
                const placeDesc = cleanParam('placeDesc');
                const meterModel = cleanParam('meterModel');
                const custType = cleanParam('customerType');
                const unitNatId = cleanParam('unitNatId', '');
                const sector = cleanParam('sector', 'المنيا شمال');
                const publicAdmin = cleanParam('publicAdmin', 'بنى مزار شرق');
                const subAdmin = cleanParam('subAdmin', publicAdmin);
                const date = cleanParam('date', new Date().toLocaleDateString('en-CA').replace(/-/g, '/'));
                const chargeType = cleanParam('type', 'نقدي');
                const cashier = cleanParam('cashier');
                const printer = cleanParam('printer', cashier);
                const nowPrint = new Date().toISOString().slice(0, 16).replace('T', ' ').replace(/-/g, '/');
                const accParts = accountRef !== '-' ? accountRef.split('/') : [];

                const receiptHtml = isThermal ? `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
    <meta charset="UTF-8">
    <title>إيصال السداد الحراري - ${receiptNo}</title>
    <link href="https://fonts.googleapis.com/css2?family=Tajawal:wght@400;700;800;900&display=swap" rel="stylesheet">
    <style>
        @page { size: 80mm auto; margin: 2mm; }
        * { box-sizing: border-box; }
        body { font-family: 'Tajawal', Arial, sans-serif; background: #fff; color: #000; margin: 0 auto; padding: 6px; width: 76mm; font-size: 11px; direction: rtl; }
        .top-line { text-align: center; border-bottom: 1.5px solid #000; padding-bottom: 3px; margin-bottom: 5px; font-weight: 800; font-size: 11px; }
        .org { text-align: center; font-weight: 900; line-height: 1.45; margin-bottom: 6px; font-size: 12px; }
        .tbl { width: 100%; border-collapse: collapse; border: 1px solid #cbd5e1; margin-bottom: 6px; font-size: 11px; }
        .tbl th, .tbl td { border: 1px solid #cbd5e1; padding: 4px 6px; }
        .tbl th.sec { background: #f8fafc; font-weight: 900; text-align: center; font-size: 12px; }
        .tbl td.lbl { width: 42%; font-weight: 800; background: #f8fafc; }
        .tbl td.val { text-align: center; font-weight: 800; }
        .btm-line { text-align: center; border-top: 1px solid #000; padding-top: 4px; margin-top: 6px; font-weight: 800; font-size: 10.5px; }
        @media print { .no-print { display: none; } }
    </style>
</head>
<body onload="window.print()">
    <div class="no-print" style="margin-bottom:8px;text-align:center;"><button onclick="window.print()" style="background:#16a34a;color:#fff;border:none;padding:6px 14px;border-radius:6px;font-weight:800;cursor:pointer;">طباعة الإيصال الحراري</button></div>
    <div class="top-line">تم التطوير بواسطة CyShield</div>
    <div class="org">
        <div style="font-size:13.5px;">الشركة القابضة لكهرباء مصر</div>
        <div style="font-size:13px;">شركة مصر الوسطي لتوزيع الكهرباء</div>
        <div>قطاع : ${sector}</div>
        <div>ادارة عامة : ${publicAdmin}</div>
        <div>ادارة فرعية : ${subAdmin}</div>
        <div>التسجيل الضريبي : 857-556384</div>
    </div>
    <table class="tbl">
        <tr><th colspan="2" class="sec">بيانات المشترك</th></tr>
        <tr><td class="lbl">مرجع الحساب</td><td class="val" style="font-family:monospace;">${accountRef}</td></tr>
        <tr><td class="lbl">رقم المشترك</td><td class="val" style="font-family:monospace;">${custCode}</td></tr>
        <tr><td class="lbl">اسم المشترك</td><td class="val">${name}</td></tr>
        <tr><td class="lbl">نوع النشاط</td><td class="val">${activity}</td></tr>
        <tr><td class="lbl">وصف المكان</td><td class="val">${placeDesc}</td></tr>
        <tr><td class="lbl">رقم العداد</td><td class="val" style="font-family:monospace;">${meter}</td></tr>
        <tr><td class="lbl">العنوان</td><td class="val">${address}</td></tr>
        <tr><td class="lbl">الرقم القومي العقاري</td><td class="val" style="font-family:monospace;">${unitNatId}</td></tr>
        <tr><th colspan="2" class="sec">تفاصيل عملية الشحن</th></tr>
        <tr><td class="lbl">التاريخ</td><td class="val" style="font-family:monospace;">${date}</td></tr>
        <tr><td class="lbl">رقم السداد</td><td class="val" style="font-family:monospace;">${receiptNo}</td></tr>
        <tr><td class="lbl">القائم بالشحن</td><td class="val">${cashier}</td></tr>
        <tr><td class="lbl">القائم بالطباعة</td><td class="val">${printer}</td></tr>
        <tr><td class="lbl">الرسوم</td><td class="val" style="font-family:monospace;">${fees.toFixed(2)}</td></tr>
        <tr><td class="lbl">الغرامات</td><td class="val" style="font-family:monospace;">${abuse.toFixed(2)}</td></tr>
        <tr><td class="lbl">قيمة الدفعة</td><td class="val" style="font-family:monospace;">${credit.toFixed(2)}</td></tr>
        <tr><td class="lbl">رسوم النظافة</td><td class="val" style="font-family:monospace;">${cleaningFee.toFixed(2)}</td></tr>
        <tr><td class="lbl">نوع السداد</td><td class="val">${chargeType}</td></tr>
        <tr><th colspan="2" class="sec">المديونيات</th></tr>
        <tr><td class="lbl">قسط المديونية</td><td class="val" style="font-family:monospace;">${debit.toFixed(2)}</td></tr>
        <tr><td class="lbl">المديونيات المتبقية</td><td class="val" style="font-family:monospace;">${remainingDebt.toFixed(2)}</td></tr>
        <tr><td class="lbl">صافي الشحنة</td><td class="val" style="font-family:monospace;">${netCharge.toFixed(2)}</td></tr>
        <tr><td class="lbl" style="font-weight:900;">المطلوب</td><td class="val" style="font-family:monospace;font-size:13px;font-weight:900;">${val.toFixed(2)}</td></tr>
    </table>
    <div class="btm-line">تم التطوير بواسطة CyShield</div>
</body>
</html>` : `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
    <meta charset="UTF-8">
    <title>فاتورة شحن العداد المدفوع مقدما - ${receiptNo}</title>
    <link href="https://fonts.googleapis.com/css2?family=Tajawal:wght@400;700;800;900&display=swap" rel="stylesheet">
    <style>
        @page { size: A4 portrait; margin: 10mm; }
        * { box-sizing: border-box; }
        body { font-family: 'Tajawal', Arial, sans-serif; background: #fff; color: #000; margin: 0; padding: 14px; font-size: 12px; direction: rtl; }
        .top-strip { display: flex; justify-content: space-between; border-bottom: 1.5px solid #000; padding-bottom: 4px; margin-bottom: 10px; font-weight: 800; font-size: 11px; }
        .hdr-grid { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 12px; font-weight: 800; line-height: 1.55; }
        .inv-table { width: 100%; border-collapse: collapse; border: 1.5px solid #000; font-size: 11.5px; }
        .inv-table th, .inv-table td { border: 1px solid #000; padding: 4px 6px; text-align: center; }
        .inv-table th { background: #f8fafc; font-weight: 900; }
        .lbl-cell { background: #f8fafc; font-weight: 800; text-align: right !important; }
        .sigs { display: flex; justify-content: space-between; margin: 16px 8px 8px; font-weight: 800; font-size: 12px; }
        .stamp-note { text-align: center; font-size: 12px; font-weight: 700; color: #475569; margin: 12px 0; }
        .btm-strip { display: flex; justify-content: space-between; border-top: 1px solid #000; padding-top: 4px; margin-top: 18px; font-size: 11px; font-weight: 800; }
        @media print { .no-print { display: none; } body { padding: 0; } }
    </style>
</head>
<body onload="window.print()">
    <div class="no-print" style="margin-bottom:10px;text-align:center;"><button onclick="window.print()" style="background:#0284c7;color:#fff;border:none;padding:8px 18px;border-radius:6px;font-weight:800;cursor:pointer;">طباعة الإيصال</button></div>
    <div class="top-strip"><span>تم التطوير بواسطة CyShield</span><span>القائم بالطباعة : ${printer}</span><span>${nowPrint}</span></div>
    <div class="hdr-grid">
        <div style="text-align:right;">
            <div style="font-size:14px;font-weight:900;">الشركة القابضة لكهرباء مصر</div>
            <div style="font-size:13px;font-weight:900;">شركة مصر الوسطي لتوزيع الكهرباء</div>
            <div>قطاع : ${sector}</div>
            <div>ادارة عامة : ${publicAdmin}</div>
            <div>ادارة فرعية : ${subAdmin}</div>
        </div>
        <div style="text-align:center;flex:1;">
            <div>التسجيل الضريبي : 857-556384</div>
            <div style="font-size:15px;font-weight:900;">فاتورة شحن العداد المدفوع مقدما</div>
            <div>كود المشترك / ${custCode}</div>
            <div>نوع المشترك / ${custType}</div>
        </div>
        <div style="min-width:90px;text-align:left;padding-top:26px;font-weight:800;">ايصال رئيسي</div>
    </div>
    <table class="inv-table">
        <tr>
            <th>صافي الشحن</th><th>رقم الايصال</th><th>نوع السداد</th>
            <th>فرعي</th><th>حساب</th><th>يومية</th><th>منطقة</th><th>هندسة</th><th>ادارة</th>
        </tr>
        <tr>
            <td style="font-weight:900;">${netCharge.toFixed(2)}</td>
            <td style="font-family:monospace;font-weight:800;">${receiptNo}</td>
            <td style="font-weight:800;">${chargeType}</td>
            <td>${accParts[4] ?? ''}</td><td>${accParts[3] ?? ''}</td><td>${accParts[2] ?? ''}</td><td>${accParts[1] ?? ''}</td><td></td><td>${accParts[0] ?? ''}</td>
        </tr>
        <tr>
            <td class="lbl-cell">الرسوم</td><td style="font-family:monospace;">${fees.toFixed(2)}</td>
            <td colspan="7" rowspan="4" style="text-align:right;padding:8px 12px;font-weight:800;line-height:1.7;">
                <div>الاسم/ ${name}</div>
                <div>العنوان/ ${address}</div>
                <div>المنطقة/ ${subAdmin}</div>
            </td>
        </tr>
        <tr><td class="lbl-cell">رسوم نظافة</td><td style="font-family:monospace;">${cleaningFee.toFixed(2)}</td></tr>
        <tr><td class="lbl-cell">قسط المديونية / ديون</td><td style="font-family:monospace;">${debit.toFixed(2)}</td></tr>
        <tr><td class="lbl-cell">غرامات / تلاعب</td><td style="font-family:monospace;">${abuse.toFixed(2)}</td></tr>
        <tr>
            <td class="lbl-cell">قيمة الدفعة</td><td style="font-family:monospace;">${credit.toFixed(2)}</td>
            <td colspan="2" class="lbl-cell">وصف المكان</td><td colspan="5" style="font-weight:800;">${placeDesc}</td>
        </tr>
        <tr>
            <td class="lbl-cell">اجمالي الرسوم</td><td style="font-family:monospace;">${fees.toFixed(2)}</td>
            <td colspan="2" class="lbl-cell">نوع النشاط</td><td colspan="5" style="font-weight:800;">${activity}</td>
        </tr>
        <tr>
            <td class="lbl-cell">قوة / نوع العداد</td><td style="font-family:monospace;">${meterModel}</td>
            <td colspan="2" class="lbl-cell">رقم العداد</td><td colspan="5" style="font-family:monospace;font-weight:800;">${meter}</td>
        </tr>
        <tr>
            <td class="lbl-cell">المديونيات المتبقية</td><td style="font-family:monospace;">${remainingDebt.toFixed(2)}</td>
            <td colspan="2" class="lbl-cell">الرقم القومي العقاري</td><td colspan="5" style="font-family:monospace;">${unitNatId || '-'}</td>
        </tr>
        <tr>
            <th style="background:#f1f5f9;">اجمالي المدفوع</th>
            <th style="font-family:monospace;font-size:13px;background:#f1f5f9;">${val.toFixed(2)}</th>
            <th colspan="7" style="background:#f1f5f9;">ايصال معتمد من منظومة الشحن الموحد</th>
        </tr>
    </table>
    <div class="sigs">
        <div>القائم بالشحن: ${cashier} &nbsp;&nbsp;|&nbsp;&nbsp; تاريخ الشحن: ${date}</div>
        <div>القائم بالطباعة: ${printer} &nbsp;&nbsp;|&nbsp;&nbsp; تاريخ الطباعة: ${nowPrint}</div>
    </div>
    <div class="stamp-note">لا يعتد بايصال الشحن بدون ختم الشركة</div>
    <div class="btm-strip"><span>تم التطوير بواسطة CyShield</span><span>شركة مصر الوسطي لتوزيع الكهرباء</span><span>صفحة 1 من 1</span></div>
</body>
</html>`;

                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end(receiptHtml);
                return;
            }

            // Serve local static PDF.js assets cleanly
            if (pathname === '/public/pdfjs/pdf.min.js' || pathname === '/public/pdfjs/pdf.worker.min.js') {
                const filePath = path.join(__dirname, pathname.replace(/^\//, ''));
                if (fs.existsSync(filePath)) {
                    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
                    fs.createReadStream(filePath).pipe(res);
                    return;
                }
            }

            // 7.4 Customer Meter Movements Statement PDF (تقرير حركات العداد الرسمي)
            if (pathname === '/api/customer/movements-pdf' || pathname === '/api/meedco/movements-pdf') {
                const body = await getBody();
                const customerId = url.searchParams.get('customerId') || body.customerId || url.searchParams.get('id') || body.id;
                const result = await nativeEngine.getCustomerMeterMovementsPDF(customerId);
                if (result && result.success && result.buffer) {
                    if (url.searchParams.get('format') === 'json') {
                        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
                        res.end(JSON.stringify({ success: true, base64: result.buffer.toString('base64') }));
                        return;
                    }
                    res.writeHead(200, {
                        'Content-Type': 'application/pdf',
                        'Content-Disposition': 'inline; filename="meter-movements-' + (customerId || 'meedco') + '.pdf"',
                        'Content-Length': result.buffer.length,
                        'Access-Control-Allow-Origin': '*'
                    });
                    res.end(result.buffer);
                    return;
                }
                res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
                res.end(JSON.stringify(result || { success: false, message: 'فشل استخراج تقرير حركات العداد' }));
                return;
            }

            // 7.5 Customer Initial Charge PDF (إيصال الشحنة المبدئية)
            if (pathname === '/api/customer/initial-charge-pdf' || pathname === '/api/meedco/initial-charge-pdf') {
                const body = await getBody();
                const targetId = url.searchParams.get('id') || url.searchParams.get('customerId') || body.id || body.customerId;
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.getInitialChargePDFLive(targetId);
                if (result && result.success && result.buffer) {
                    if (url.searchParams.get('format') === 'json') {
                        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
                        res.end(JSON.stringify({ success: true, base64: result.buffer.toString('base64') }));
                        return;
                    }
                    res.writeHead(200, {
                        'Content-Type': 'application/pdf',
                        'Content-Disposition': 'inline; filename="initial-charge-' + (targetId || 'meedco') + '.pdf"',
                        'Content-Length': result.buffer.length,
                        'Access-Control-Allow-Origin': '*'
                    });
                    res.end(result.buffer);
                    return;
                }
                res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
                res.end(JSON.stringify(result || { success: false, message: 'فشل استخراج إيصال الشحنة المبدئية' }));
                return;
            }

            // 7.6 Customer Contract PDF (العقد)
            if (pathname === '/api/customer/contract-pdf') {
                const body = await getBody();
                const targetId = url.searchParams.get('id') || url.searchParams.get('customerId') || body.id || body.customerId;
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.getCustomerContractPDFLive(targetId);
                if (result && result.success && result.buffer) {
                    res.writeHead(200, {
                        'Content-Type': 'application/pdf',
                        'Content-Disposition': 'inline; filename="customer-contract-' + (targetId || 'doc') + '.pdf"',
                        'Content-Length': result.buffer.length,
                        'Access-Control-Allow-Origin': '*'
                    });
                    res.end(result.buffer);
                    return;
                }
                res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
                res.end(JSON.stringify(result || { success: false, message: 'فشل استخراج نموذج العقد' }));
                return;
            }

            // 7.7 Exchange Customer Order PDF (أذون صرف العدادات)
            if (pathname === '/api/customer/exchange-order-pdf') {
                const body = await getBody();
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.getExchangeCustomerOrderPDFLive(body || {});
                if (result && result.success && result.buffer) {
                    res.writeHead(200, {
                        'Content-Type': 'application/pdf',
                        'Content-Disposition': 'inline; filename="exchange-order.pdf"',
                        'Content-Length': result.buffer.length,
                        'Access-Control-Allow-Origin': '*'
                    });
                    res.end(result.buffer);
                    return;
                }
                res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
                res.end(JSON.stringify(result || { success: false, message: 'فشل استخراج أذون صرف العدادات' }));
                return;
            }

            // 7.8 Unified Customer Action PDFs (طباعة إذن غيار / شهادة إدارية / استهلاك / كودي / قراءة عداد)
            if (pathname === '/api/customer/report-pdf') {
                const body = req.method === 'POST' ? await getBody() : {};
                const reportType = url.searchParams.get('type') || body.type || '';
                const targetId = url.searchParams.get('id') || body.id || body.customerId || '';
                const extra = Object.assign({}, Object.fromEntries(url.searchParams.entries()), body || {});
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.getCustomerReportPdfLive(reportType, targetId, extra);
                if (result && result.success && result.buffer) {
                    res.writeHead(200, {
                        'Content-Type': 'application/pdf',
                        'Content-Disposition': 'inline; filename="' + encodeURIComponent(reportType || 'report') + '.pdf"',
                        'Content-Length': result.buffer.length,
                        'Access-Control-Allow-Origin': '*'
                    });
                    res.end(result.buffer);
                    return;
                }
                res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
                res.end(JSON.stringify(result || { success: false, message: 'تعذر استخراج ملف PDF المطلوب من المنظومة' }));
                return;
            }

            // 7.9 Unified Customer Gear Action Bootstrap & Execution
            if (pathname === '/api/customer/action-bootstrap') {
                const body = req.method === 'POST' ? await getBody() : {};
                const action = url.searchParams.get('action') || body.action || '';
                const targetId = url.searchParams.get('id') || url.searchParams.get('customerId') || body.id || body.customerId || '';
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.getCustomerActionBootstrapLive(action, targetId, body);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/customer/action-execute' && req.method === 'POST') {
                const body = await getBody();
                const action = body.action || url.searchParams.get('action') || '';
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.executeCustomerActionLive(action, body);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            // 7.1 Search Customer by Chassis / Code
            if (pathname === '/api/customer/search' || pathname === '/api/customer-search') {
                const term = url.searchParams.get('term') || url.searchParams.get('q');
                const body = await getBody();
                const searchTerm = term || body.term || body.q;
                const result = await nativeEngine.searchCustomer(searchTerm);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/customer/check-status') {
                const body = req.method === 'POST' ? await getBody() : {};
                const customerId = url.searchParams.get('customerId') || url.searchParams.get('id') || body.customerId || body.id || '';
                const permission = url.searchParams.get('permission') || body.permission || 'Elec.Permissions.Cards.Charges';
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.checkCustomerStatusLive(customerId, permission);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            // 8. General Read Smart Card
            if (pathname === '/api/read-smart-card' || pathname === '/api/read-card') {
                const result = await nativeEngine.readSmartCard();
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            // 9. Control Card APIs
            if (pathname === '/api/read-control-card') {
                const body = req.method === 'POST' ? await getBody() : {};
                const vendorCode = body?.vendorCode || url.searchParams.get('vendorCode') || 0;
                const result = await nativeEngine.readControlCard(vendorCode ? { vendorCode: Number(vendorCode) } : {});
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/meter-companies-with-code') {
                const result = await nativeEngine.getMeterCompaniesWithCode();
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/renew-control-card') {
                const body = await getBody();
                const cardId = body.cardId || url.searchParams.get('cardId');
                const generationType = body.generationType || url.searchParams.get('generationType');
                const vendorCode = body.vendorCode || url.searchParams.get('vendorCode');
                const result = await nativeEngine.renewControlCard(cardId, generationType, vendorCode);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/control-card-metadata') {
                const result = await nativeEngine.getControlCardMetadata();
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/meter-types') {
                const companyId = url.searchParams.get('companyId');
                const result = await nativeEngine.getMeterTypesForCompany(companyId);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/issue-control-card') {
                const body = await getBody();
                const result = await nativeEngine.issueControlCard(body);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/clear-control-card') {
                const result = await nativeEngine.clearControlCard();
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname.startsWith('/api/control-card/details/')) {
                const rawId = pathname.slice('/api/control-card/details/'.length);
                let detailId = rawId;
                try { detailId = decodeURIComponent(rawId); } catch (_) {}
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.getControlCardDetailsLive(detailId);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/control-card/active') {
                const result = typeof nativeEngine.getActiveControlCard === 'function'
                    ? nativeEngine.getActiveControlCard()
                    : { success: false, message: 'Not implemented' };
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/control-card/history') {
                const result = typeof nativeEngine.getControlCardsHistory === 'function'
                    ? nativeEngine.getControlCardsHistory()
                    : { success: false, message: 'Not implemented' };
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/control-card/select') {
                const body = await getBody();
                const cardId = body.cardId || url.searchParams.get('cardId');
                const result = typeof nativeEngine.setActiveControlCard === 'function'
                    ? nativeEngine.setActiveControlCard(cardId)
                    : { success: false, message: 'Not implemented' };
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/tech-collect-card/read') {
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.readTechCollectCardLive();
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/tech-collect-card/renew') {
                const unifiedClient = require('./unifiedCardClient');
                const body = await getBody();
                const result = await unifiedClient.renewTechCollectCardLive(body.cardId, body.generationType, body.vendorCode);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname.startsWith('/api/tech-collect-card/details/')) {
                const detailId = pathname.replace('/api/tech-collect-card/details/', '');
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.getTechCollectCardDetailsLive(detailId);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            // 9B. MEEDCO Employees, Roles & Permissions Interactive APIs
            if (pathname === '/api/staff/bootstrap') {
                const unifiedClient = require('./unifiedCardClient');
                const forceRefresh = url.searchParams.get('refresh') === '1';
                const result = await unifiedClient.getMeedcoUsersRolesBootstrapLive(forceRefresh);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/staff/hydration-status') {
                const unifiedClient = require('./unifiedCardClient');
                const includeUsers = url.searchParams.get('includeUsers') === '1';
                const result = await unifiedClient.getUsersHydrationStatusLive(includeUsers);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/staff/hydrate-ids' && req.method === 'POST') {
                const unifiedClient = require('./unifiedCardClient');
                const body = await getBody();
                const result = await unifiedClient.hydrateSpecificUserIdsLive(body?.ids || []);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/staff/state') {
                const unifiedClient = require('./unifiedCardClient');
                if (req.method === 'POST') {
                    const body = await getBody();
                    const saved = unifiedClient.saveStaffRolesStore(body || {});
                    res.writeHead(200);
                    res.end(JSON.stringify(saved));
                    return;
                }
                const store = unifiedClient.loadStaffRolesStore();
                res.writeHead(200);
                res.end(JSON.stringify({ success: true, ...store }));
                return;
            }

            if (pathname.startsWith('/api/staff/user/')) {
                const userId = decodeURIComponent(pathname.slice('/api/staff/user/'.length));
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.getMeedcoUserByIdLive(userId);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/staff/save-user' && req.method === 'POST') {
                const unifiedClient = require('./unifiedCardClient');
                const body = await getBody();
                const result = await unifiedClient.saveMeedcoUserLive(body || {});
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/staff/delete-user' && req.method === 'POST') {
                const unifiedClient = require('./unifiedCardClient');
                const body = await getBody();
                const result = await unifiedClient.deleteMeedcoUserLive(body?.id);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/staff/assign-roles' && req.method === 'POST') {
                const unifiedClient = require('./unifiedCardClient');
                const body = await getBody();
                const result = await unifiedClient.assignMeedcoUserRolesLive(body?.userId, body?.rolesIds || []);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/staff/change-password' && req.method === 'POST') {
                const unifiedClient = require('./unifiedCardClient');
                const body = await getBody();
                const result = await unifiedClient.changeMeedcoUserPasswordLive(
                    body?.userId,
                    body?.newPassword,
                    body?.confirmNewPassword,
                    body?.oldPassword || ''
                );
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/staff/update-log-level' && req.method === 'POST') {
                const unifiedClient = require('./unifiedCardClient');
                const body = await getBody();
                const result = await unifiedClient.updateMeedcoUserLogLevelLive(body?.id, body?.logLevel);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname.startsWith('/api/staff/role/')) {
                const roleId = decodeURIComponent(pathname.slice('/api/staff/role/'.length));
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.getMeedcoRoleDetailsLive(roleId);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/staff/save-role' && req.method === 'POST') {
                const unifiedClient = require('./unifiedCardClient');
                const body = await getBody();
                const result = await unifiedClient.saveMeedcoRoleLive(body || {});
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/staff/delete-role' && req.method === 'POST') {
                const unifiedClient = require('./unifiedCardClient');
                const body = await getBody();
                const result = await unifiedClient.deleteMeedcoRoleLive(body?.id);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            // 10. Debts & Fees APIs
            if (pathname === '/api/debts') {
                const store = getDebtsStore();
                if (req.method === 'POST') {
                    const newDebt = await getBody();
                    if (!newDebt.id) newDebt.id = 'DEBT-' + Date.now().toString().slice(-6);
                    store.debts.unshift(newDebt);
                    saveDebtsStore(store);
                    res.writeHead(200);
                    res.end(JSON.stringify({ success: true, message: 'تم حفظ الدين بنجاح', data: newDebt }));
                    return;
                }
                res.writeHead(200);
                res.end(JSON.stringify({ success: true, data: store.debts, count: store.debts.length }));
                return;
            }

            if (pathname.startsWith('/api/debts/customer/')) {
                const custId = decodeURIComponent(pathname.split('/').pop());
                const resData = await nativeEngine.getCustomerDebts(custId);
                res.writeHead(200);
                res.end(JSON.stringify(resData));
                return;
            }

            if (pathname === '/api/debts/types' || pathname === '/api/debt-types') {
                const resData = await nativeEngine.getLiveDebtTypes();
                res.writeHead(200);
                res.end(JSON.stringify(resData));
                return;
            }

            if (pathname === '/api/debts/create' && req.method === 'POST') {
                const body = await getBody();
                const resData = await nativeEngine.createCustomerDebt(body);
                res.writeHead(200);
                res.end(JSON.stringify(resData));
                return;
            }

            if (pathname === '/api/debts/pay-installment' && req.method === 'POST') {
                const body = await getBody();
                const { debtId, customerId, amount, seq, receiptNumber, payOffId, payAll, payFromCredit, paymentTypeId, directPaymentWayId, xmin, debitPayType, advancePaymentType, noOfInstallments } = body;
                try {
                    const mc = require('./maasaraClient');
                    if (mc.isMaasaraId(debtId)) {
                        const msPay = await mc.payMaasaraDebt({
                            debitId: debtId,
                            paidAmt: Number(amount) || 0,
                            debitPayType: debitPayType || 1,
                            advancePaymentType: advancePaymentType || 0,
                            noOfInstallments: noOfInstallments || 1
                        });
                        res.writeHead(200);
                        res.end(JSON.stringify(msPay));
                        return;
                    }
                } catch (_) {}

                // Route live MEEDCO GUID debts directly to Primary MEEDCO /Debt/payDebts or /Debt/PayDebtPayOff
                const isGuidDebt = /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(String(debtId || ''));
                if (isGuidDebt && unifiedClient && typeof unifiedClient.payCustomerDebtLive === 'function') {
                    const livePayRes = await unifiedClient.payCustomerDebtLive({
                        debtId,
                        customerId,
                        amount,
                        seq,
                        receiptNumber,
                        payOffId,
                        payAll,
                        payFromCredit,
                        paymentTypeId,
                        directPaymentWayId,
                        xmin
                    });
                    res.writeHead(200);
                    res.end(JSON.stringify(livePayRes));
                    return;
                }

                const store = getDebtsStore();
                const debt = store.debts.find(d => String(d.id) === String(debtId));
                if (debt) {
                    const payAmt = Number(amount) || Number(debt.installmentAmount);
                    debt.paidAmount = Number(((debt.paidAmount || 0) + payAmt).toFixed(2));
                    debt.remainingAmount = Number(Math.max(0, (debt.remainingAmount || 0) - payAmt).toFixed(2));
                    debt.paidInstallmentsCount = (debt.paidInstallmentsCount || 0) + 1;
                    if (debt.remainingAmount <= 0) {
                        debt.status = 'Completed';
                        debt.statusName = 'منتهي ومسدد بالكامل';
                    }
                    if (debt.installments && debt.installments.length > 0) {
                        const inst = debt.installments.find(i => (seq ? i.seq === seq : i.status !== 'مسدد'));
                        if (inst) {
                            inst.status = 'مسدد';
                            inst.paidAmount = payAmt;
                            const _d = new Date(); inst.payDate = `${_d.getDate()}/${String(_d.getMonth() + 1).padStart(2, '0')}/${_d.getFullYear()}`;
                            if (receiptNumber) inst.receiptNumber = receiptNumber;
                        }
                    }
                    saveDebtsStore(store);
                    res.writeHead(200);
                    res.end(JSON.stringify({ success: true, message: 'تم سداد القسط بنجاح', debt }));
                    return;
                }
                res.writeHead(404);
                res.end(JSON.stringify({ success: false, message: 'الدين غير موجود' }));
                return;
            }

            if (pathname === '/api/debts/pay-payoff' && req.method === 'POST') {
                const { payOffId } = await getBody();
                const resData = await unifiedClient.payDebtPayOffLive(payOffId);
                res.writeHead(200);
                res.end(JSON.stringify(resData));
                return;
            }

            if (pathname.startsWith('/api/debts/') && req.method === 'DELETE') {
                const debtId = decodeURIComponent(pathname.split('/').pop());
                const store = getDebtsStore();
                store.debts = store.debts.filter(d => String(d.id) !== String(debtId));
                saveDebtsStore(store);
                res.writeHead(200);
                res.end(JSON.stringify({ success: true, message: 'تم حذف الدين بنجاح' }));
                return;
            }

            if (pathname === '/api/debts/delay' && req.method === 'POST') {
                const { debtId, customerId, newDueDate, numberOfDelayInMonths, notes, payOffIds } = await getBody();
                try {
                    const mc = require('./maasaraClient');
                    if (mc.isMaasaraId(debtId)) {
                        const msDelay = await mc.delayMaasaraDebt({
                            debitId: debtId,
                            numberOfDelayInMonths: Number(numberOfDelayInMonths) || 1,
                            notes: notes || ''
                        });
                        res.writeHead(200);
                        res.end(JSON.stringify(msDelay));
                        return;
                    }
                } catch (_) {}

                const isGuidDebt = /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(String(debtId || ''));
                if (isGuidDebt && unifiedClient && typeof unifiedClient.delayCustomerDebtLive === 'function') {
                    const liveDelayRes = await unifiedClient.delayCustomerDebtLive({
                        debtId,
                        customerId,
                        newDueDate,
                        numberOfDelayInMonths,
                        payOffIds
                    });
                    res.writeHead(200);
                    res.end(JSON.stringify(liveDelayRes));
                    return;
                }

                const store = getDebtsStore();
                const debt = store.debts.find(d => String(d.id) === String(debtId));
                if (debt) {
                    debt.status = 'Delayed';
                    debt.statusName = 'مؤجل';
                    debt.nextDueDate = newDueDate || new Date(Date.now() + 30 * 86400000).toLocaleDateString('ar-EG');
                    saveDebtsStore(store);
                    res.writeHead(200);
                    res.end(JSON.stringify({ success: true, message: 'تم تأجيل الدين بنجاح', debt }));
                    return;
                }
                res.writeHead(404);
                res.end(JSON.stringify({ success: false, message: 'الدين غير موجود' }));
                return;
            }

            if (pathname === '/api/debt-types') {
                const store = getDebtsStore();
                res.writeHead(200);
                res.end(JSON.stringify({ success: true, data: store.debtTypes }));
                return;
            }

            if (pathname === '/api/fees') {
                const adminEngine = require('./meedcoAdminEngine');
                if (req.method === 'POST') {
                    const body = await getBody();
                    const resData = await adminEngine.createModuleItem('fees', body);
                    res.writeHead(200);
                    res.end(JSON.stringify(resData));
                    return;
                }
                if (req.method === 'PUT') {
                    const body = await getBody();
                    const resData = await adminEngine.updateModuleItem('fees', body);
                    res.writeHead(200);
                    res.end(JSON.stringify(resData));
                    return;
                }
                if (req.method === 'DELETE') {
                    const id = url.searchParams.get('id') || '';
                    const resData = await adminEngine.deleteModuleItem('fees', id);
                    res.writeHead(200);
                    res.end(JSON.stringify(resData));
                    return;
                }
                const liveFees = await adminEngine.getModuleData('fees');
                const store = getDebtsStore();
                const mergedFees = (Array.isArray(liveFees?.data) && liveFees.data.length > 0) ? liveFees.data : (store.fees || []);
                res.writeHead(200);
                res.end(JSON.stringify({ success: true, mode: liveFees?.mode || 'local_store', data: mergedFees }));
                return;
            }

            if (pathname === '/api/cleaning-exceptions') {
                const adminEngine = require('./meedcoAdminEngine');
                const store = getDebtsStore();
                if (req.method === 'POST') {
                    const body = await getBody();
                    store.cleaningExceptions = store.cleaningExceptions || [];
                    store.cleaningExceptions.push(body);
                    saveDebtsStore(store);
                    const resData = await adminEngine.createModuleItem('cleaning-exceptions', body);
                    res.writeHead(200);
                    res.end(JSON.stringify(resData));
                    return;
                }
                if (req.method === 'DELETE') {
                    const id = url.searchParams.get('id') || '';
                    store.cleaningExceptions = (store.cleaningExceptions || []).filter(x => String(x.id) !== String(id));
                    saveDebtsStore(store);
                    const resData = await adminEngine.deleteModuleItem('cleaning-exceptions', id);
                    res.writeHead(200);
                    res.end(JSON.stringify(resData));
                    return;
                }
                const liveCe = await adminEngine.getModuleData('cleaning-exceptions');
                const mergedCe = (Array.isArray(liveCe?.data) && liveCe.data.length > 0) ? liveCe.data : (store.cleaningExceptions || []);
                res.writeHead(200);
                res.end(JSON.stringify({ success: true, mode: liveCe?.mode || 'local_store', data: mergedCe }));
                return;
            }

            if (pathname === '/api/peak-debt-settings') {
                const adminEngine = require('./meedcoAdminEngine');
                const store = getDebtsStore();
                if (req.method === 'POST') {
                    const body = await getBody();
                    if (body && body.activityId !== undefined) {
                        store.peakDebtRules = store.peakDebtRules || [];
                        const saved = await adminEngine.createModuleItem('peak-debt-settings', body);
                        res.writeHead(200);
                        res.end(JSON.stringify(saved));
                        return;
                    }
                    store.peakDebtSettings = body;
                    saveDebtsStore(store);
                    res.writeHead(200);
                    res.end(JSON.stringify({ success: true, message: 'تم حفظ إعدادات ذروة الجهد', data: store.peakDebtSettings }));
                    return;
                }
                if (req.method === 'PUT') {
                    const body = await getBody();
                    const saved = await adminEngine.updateModuleItem('peak-debt-settings', body);
                    res.writeHead(200);
                    res.end(JSON.stringify(saved));
                    return;
                }
                if (req.method === 'DELETE') {
                    const id = url.searchParams.get('id') || '';
                    const delRes = await adminEngine.deleteModuleItem('peak-debt-settings', id);
                    res.writeHead(200);
                    res.end(JSON.stringify(delRes));
                    return;
                }
                const livePeak = await adminEngine.getModuleData('peak-debt-settings');
                res.writeHead(200);
                res.end(JSON.stringify({
                    success: true,
                    mode: livePeak?.mode || 'local_store',
                    data: store.peakDebtSettings,
                    rules: livePeak?.data || []
                }));
                return;
            }

            // 11. Dropdowns
            if (pathname === '/api/customers-dropdown/sectors') {
                const result = await nativeEngine.getSectorsDropdown();
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname.startsWith('/api/customers-dropdown/public-admins/')) {
                const sectorId = pathname.replace('/api/customers-dropdown/public-admins/', '');
                const result = await nativeEngine.getPublicAdminsDropdown(sectorId);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname.startsWith('/api/customers-dropdown/sub-admins/')) {
                const pubId = pathname.replace('/api/customers-dropdown/sub-admins/', '');
                const result = await nativeEngine.getSubAdminsDropdown(pubId);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname.startsWith('/api/customers-dropdown/regions/')) {
                const subId = pathname.replace('/api/customers-dropdown/regions/', '');
                const result = await nativeEngine.getRegionsDropdown(subId);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname.startsWith('/api/customers-dropdown/dailys/')) {
                const regId = pathname.replace('/api/customers-dropdown/dailys/', '');
                const result = await nativeEngine.getDailysDropdown(regId);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/customers-dropdown/types') {
                const flag = url.searchParams.get('flag') || '1';
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.getCustomerTypesDropdownLive(Number(flag));
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname.startsWith('/api/customers-dropdown/places/')) {
                const actId = pathname.replace('/api/customers-dropdown/places/', '');
                const result = await nativeEngine.getPlaceDescsDropdown(actId);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname.startsWith('/api/customers-dropdown/places-by-type/')) {
                const typeId = pathname.replace('/api/customers-dropdown/places-by-type/', '');
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.getPlaceDescsByCustomerTypeLive(typeId);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            // 11.1 Unified Customer Filters & Form Initialization + Cascading Lookups + Validation
            if (pathname === '/api/customers-dropdown/all-filters') {
                const force = url.searchParams.get('force') !== '0';
                const flag = Number(url.searchParams.get('flag') || 1);
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.getCustomerFiltersInitLive(force, flag);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/customers-dropdown/form-init') {
                const force = url.searchParams.get('force') !== '0';
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.getCustomerFormInitLive(force);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/customers-dropdown/next-sequence') {
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.getNextCustomerSequencePreviewLive();
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/customers-dropdown/form-cascade') {
                const body = req.method === 'POST' ? await getBody() : {};
                const type = url.searchParams.get('type') || body.type;
                const params = Object.assign({}, Object.fromEntries(url.searchParams.entries()), body.params || body);
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.getCustomerFormCascadeLive(type, params);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/customers-dropdown/validate') {
                const body = await getBody();
                const type = url.searchParams.get('type') || body.type;
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.validateCustomerFieldLive(type, body.params || body);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            // 11.2 Primary Customer Workflows: Add Single, Add Bulk Project, Add Fixed Assay, Issue Initial Charge Card
            if (pathname === '/api/customer/create-primary' && req.method === 'POST') {
                const body = await getBody();
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.createPrimaryCustomerLive(body);
                res.writeHead(result.success ? 200 : 400);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/customer/create-bulk' && req.method === 'POST') {
                const body = await getBody();
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.addPrimaryBulkProjectLive(body);
                res.writeHead(result.success ? 200 : 400);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/customer/create-fixed-assay' && req.method === 'POST') {
                const body = await getBody();
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.addPrimaryFixedAssayLive(body);
                res.writeHead(result.success ? 200 : 400);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/customer/fixed-assay-result' && req.method === 'GET') {
                const id = url.searchParams.get('id') || '';
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.getFixedAssayCustomersLive(id);
                res.writeHead(result.success ? 200 : 400);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/customer/meter-template' && req.method === 'GET') {
                const buf = _buildMeterTemplateXlsx();
                res.writeHead(200, {
                    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                    'Content-Disposition': 'attachment; filename="meter_number_template.xlsx"',
                    'Content-Length': buf.length
                });
                res.end(buf);
                return;
            }

            if (pathname === '/api/customer/parse-meter-excel' && req.method === 'POST') {
                const body = await getBody();
                const parsed = _parseMeterNumbersFile(body.fileName, body.base64);
                res.writeHead(parsed.success ? 200 : 400);
                res.end(JSON.stringify(parsed));
                return;
            }

            if (pathname === '/api/customer/issue-initial-card/prepare') {
                const body = req.method === 'POST' ? await getBody() : {};
                const custId = url.searchParams.get('id') || url.searchParams.get('customerId') || body.id || body.customerId;
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.prepareIssueInitialCardLive(custId);
                res.writeHead(result.success ? 200 : 400);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/customer/issue-initial-card/execute' && req.method === 'POST') {
                const body = await getBody();
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.issueInitialChargeCardLive(body);
                res.writeHead(result.success ? 200 : 400);
                res.end(JSON.stringify(result));
                return;
            }

            // Customer Details Route
            if (pathname === '/api/customer/details' || pathname === '/api/customer-details') {
                const id = url.searchParams.get('id') || url.searchParams.get('code') || url.searchParams.get('meterNumber');
                const result = await nativeEngine.getCustomerDetails(id);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }
            
            // --- Direct MEEDCO Gateway Routes ---
            if (pathname === '/api/meedco/status') {
                const status = await nativeEngine.getMeedcoStatus();
                res.writeHead(200);
                res.end(JSON.stringify(status));
                return;
            }

            if (pathname === '/api/maasara/status') {
                const maasaraClient = require('./maasaraClient');
                res.writeHead(200);
                res.end(JSON.stringify({
                    success: true,
                    ...maasaraClient.getMaasaraStatus(),
                    customersSync: maasaraClient.getMaasaraSyncStatus()
                }));
                return;
            }

            if (pathname === '/api/maasara/customers') {
                const maasaraClient = require('./maasaraClient');
                const cached = typeof maasaraClient.getMaasaraCustomersCached === 'function'
                    ? maasaraClient.getMaasaraCustomersCached()
                    : { total: 0, syncedAt: null, items: [] };
                res.writeHead(200);
                res.end(JSON.stringify({ success: true, ...cached }));
                return;
            }

            if (pathname === '/api/maasara/sync-customers') {
                const maasaraClient = require('./maasaraClient');
                const forceSync = req.method === 'POST' || url.searchParams.get('force') === '1';
                const status = maasaraClient.startMaasaraCustomersSync(forceSync);
                res.writeHead(200);
                res.end(JSON.stringify({ success: true, ...status }));
                return;
            }

            if (pathname === '/api/maasara/discover') {
                const maasaraClient = require('./maasaraClient');
                try {
                    const info = await maasaraClient.discoverMaasaraRoutes();
                    res.writeHead(200);
                    res.end(JSON.stringify(info));
                } catch (e) {
                    res.writeHead(200);
                    res.end(JSON.stringify({ success: false, message: e.message }));
                }
                return;
            }

            if (pathname === '/api/meedco/login' && req.method === 'POST') {
                const body = (await getBody()) || {};
                if ((body.sectorName || body.subAdminName) && (!body.subAdminId || !body.publicAdminId || !body.sectorId)) {
                    try {
                        const resolvedScope = resolveMeedcoHierarchyScope({
                            sectorId: body.sectorId || '',
                            publicAdminId: body.publicAdminId || '',
                            subAdminId: body.subAdminId || '',
                            sectorName: body.sectorName || '',
                            subAdminName: body.subAdminName || ''
                        });
                        if (!body.sectorId && resolvedScope.sectorId) body.sectorId = resolvedScope.sectorId;
                        if (!body.publicAdminId && resolvedScope.publicAdminIds?.length === 1) body.publicAdminId = resolvedScope.publicAdminIds[0];
                        if (!body.subAdminId && resolvedScope.subAdminIds?.length === 1) body.subAdminId = resolvedScope.subAdminIds[0];
                    } catch (_) {}
                }
                const result = await nativeEngine.loginMeedco(body);
                if (result && result.success) {
                    // تحديث كاش مستخدمي الفرع عند الحاجة في الخلفية
                    try {
                        const unifiedClient = require('./unifiedCardClient');
                        const cfg = unifiedClient.getMeedcoConfig() || {};
                        const pubId = cfg.publicAdministrationId ?? cfg.publicAdminId ?? null;
                        const subId = cfg.subAdministrationId ?? cfg.subAdminId ?? null;
                        void fetchMeedcoUsersForScope({
                            sectorIds: cfg.sectorId ? [cfg.sectorId] : [],
                            publicAdminIds: pubId ? [pubId] : [],
                            subAdminIds: subId ? [subId] : [],
                            forceSync: false,
                            cacheToMain: unifiedClient.getClientSessionState().sessionId === 'default'
                        }).catch(() => {});
                    } catch (_) {}
                }
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/meedco/logout' && req.method === 'POST') {
                const unifiedClient = require('./unifiedCardClient');
                const result = unifiedClient.logoutClientSession();
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/meedco/users-by-scope' && req.method === 'GET') {
                try {
                    const unifiedClient = require('./unifiedCardClient');
                    const cfg = unifiedClient.getMeedcoConfig() || {};
                    const sectorName = url.searchParams.get('sectorName') || '';
                    const generalAdmin = url.searchParams.get('generalAdmin') || '';
                    const subAdminName = url.searchParams.get('subAdminName') || url.searchParams.get('branchName') || '';
                    const sectorIdParam = url.searchParams.get('sectorId') || '';
                    const pubIdParam = url.searchParams.get('publicAdminId') || '';
                    const subIdParam = url.searchParams.get('subAdminId') || '';
                    const forceSync = url.searchParams.get('forceSync') === 'true';
                    const branchesOnly = url.searchParams.get('branchesOnly') === 'true';

                    const resolved = resolveMeedcoHierarchyScope({
                        sectorId: sectorIdParam,
                        publicAdminId: pubIdParam,
                        subAdminId: subIdParam,
                        sectorName,
                        generalAdmin,
                        subAdminName
                    });

                    let sIds = resolved.sectorId ? [resolved.sectorId] : [];
                    let pIds = resolved.publicAdminIds || [];
                    let bIds = resolved.subAdminIds || [];

                    // إذا لم يُحدد قطاع أو فرع صريح، استخدم إعدادات الجلسة النشطة في المنظومة
                    if (sIds.length === 0 && !sectorName && cfg.sectorId) {
                        sIds = [cfg.sectorId];
                        const cfgPub = cfg.publicAdministrationId ?? cfg.publicAdminId;
                        const cfgSub = cfg.subAdministrationId ?? cfg.subAdminId;
                        if (pIds.length === 0 && cfgPub) pIds = [cfgPub];
                        if (bIds.length === 0 && cfgSub) bIds = [cfgSub];
                    }

                    const hasExplicitBranch = bIds.length > 0 || pIds.length > 0 || (subAdminName && subAdminName !== 'all');
                    const scopeResult = (branchesOnly || (sectorName === 'all' && !subAdminName && !sectorIdParam) || (sectorName && !hasExplicitBranch && !subIdParam))
                        ? { scopeKey: 'branches-only', users: [], fromCache: true }
                        : await fetchMeedcoUsersForScope({
                            sectorIds: sIds,
                            publicAdminIds: pIds,
                            subAdminIds: bIds,
                            forceSync,
                            cacheToMain: false
                        });

                    res.writeHead(200);
                    res.end(JSON.stringify({
                        success: true,
                        scopeKey: scopeResult.scopeKey,
                        sectorId: sIds[0] || null,
                        publicAdminIds: pIds,
                        subAdminIds: bIds,
                        branchesInSector: resolved.branchesInSector,
                        count: scopeResult.users.length,
                        data: scopeResult.users
                    }));
                } catch (e) {
                    res.writeHead(200);
                    res.end(JSON.stringify({ success: false, message: e.message, branchesInSector: [], data: [] }));
                }
                return;
            }

            if (pathname === '/api/meedco/standalone' && req.method === 'POST') {
                const body = await getBody();
                const unifiedClient = require('./unifiedCardClient');
                const result = unifiedClient.setStandaloneMode(body?.enabled !== false);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/meedco/import-token' && req.method === 'POST') {
                const body = await getBody();
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.importExistingSessionToken(body?.token, Boolean(body?.standaloneOnly));
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/meedco/logged-in-users' && req.method === 'GET') {
                const unifiedClient = require('./unifiedCardClient');
                const list = typeof unifiedClient.getLoggedInMeedcoUsersRegistry === 'function'
                    ? unifiedClient.getLoggedInMeedcoUsersRegistry()
                    : [];
                res.writeHead(200);
                res.end(JSON.stringify({ success: true, count: list.length, data: list }));
                return;
            }

            if (pathname === '/api/meedco/logged-in-users' && req.method === 'POST') {
                const body = await getBody();
                const unifiedClient = require('./unifiedCardClient');
                if (typeof unifiedClient.recordLoggedInMeedcoUser === 'function' && body && (body.username || body.fullName)) {
                    unifiedClient.recordLoggedInMeedcoUser({
                        ...body,
                        incrementLoginCount: body.incrementLoginCount !== undefined ? Boolean(body.incrementLoginCount) : false
                    });
                }
                const list = typeof unifiedClient.getLoggedInMeedcoUsersRegistry === 'function'
                    ? unifiedClient.getLoggedInMeedcoUsersRegistry()
                    : [];
                res.writeHead(200);
                res.end(JSON.stringify({ success: true, count: list.length, data: list }));
                return;
            }

            if (pathname === '/api/meedco/logged-in-users/permissions' && req.method === 'POST') {
                const body = await getBody();
                const unifiedClient = require('./unifiedCardClient');
                const list = typeof unifiedClient.saveLoggedInMeedcoUserAppOverrides === 'function'
                    ? unifiedClient.saveLoggedInMeedcoUserAppOverrides(body || {})
                    : [];
                res.writeHead(200);
                res.end(JSON.stringify({ success: true, count: list.length, data: list }));
                return;
            }

            if (pathname === '/api/meedco/current-token' && req.method === 'GET') {
                const unifiedClient = require('./unifiedCardClient');
                let tok = typeof unifiedClient.getActiveAuthToken === 'function' ? unifiedClient.getActiveAuthToken() : null;
                if (!tok) {
                    try {
                        const sess = JSON.parse(fs.readFileSync(path.join(__dirname, '.app_session.json'), 'utf8'));
                        if (sess && sess.token) tok = sess.token;
                    } catch (_) {}
                }
                res.writeHead(200);
                res.end(JSON.stringify({
                    success: Boolean(tok),
                    token: tok || '',
                    message: tok ? 'تم جلب التوكن النشط للمشاركة مع جهاز آخر' : 'لا توجد جلسة نشطة حالياً'
                }));
                return;
            }

            if (pathname === '/api/meedco/report-login' && req.method === 'POST') {
                // تم فك الربط بناءً على طلب المستخدم لمنع تداخل جلسات التقارير مع البرامج الأخرى
                res.writeHead(200);
                res.end(JSON.stringify({
                    success: true,
                    message: 'جلسة تسجيل الدخول محلية ومستقلة تماماً بدون ارتباط خارجي'
                }));
                return;
            }

            if (pathname === '/api/meedco/report-logout' && req.method === 'POST') {
                res.writeHead(200);
                res.end(JSON.stringify({ success: true }));
                return;
            }

            // فحص ومزامنة الجلسة السلبية (يقرأ من متصفح Chrome دون إرسال طلبات تسجيل دخول تغلق الجلسة)
            if (pathname === '/api/meedco/auto-renew-session' && req.method === 'POST') {
                try {
                    const unifiedClient = require('./unifiedCardClient');
                    const status = await unifiedClient.getMeedcoStatus();
                    res.writeHead(200);
                    res.end(JSON.stringify({
                        success: Boolean(status && status.connected),
                        renewed: false,
                        message: status && status.connected ? 'الجلسة نشطة وصالحة' : 'الجلسة غير متصلة'
                    }));
                } catch (renewErr) {
                    res.writeHead(200);
                    res.end(JSON.stringify({ success: false, renewed: false, message: renewErr.message }));
                }
                return;
            }


            if (pathname === '/api/meedco/hierarchy') {
                const sectorId = url.searchParams.get('sectorId');
                const publicAdminId = url.searchParams.get('publicAdminId');
                const result = await nativeEngine.getMeedcoHierarchy(sectorId, publicAdminId);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            // 11.9 Customer Sequence APIs (تسلسل العداد والنظام وتقرير التسلسل)
            if ((pathname === '/api/customer/sequence' || pathname === '/api/customer-sequence') && req.method === 'GET') {
                const q = url.searchParams.get('q') || url.searchParams.get('id') || url.searchParams.get('meterNumber') || '';
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.getCustomerMeterSequenceLive(q);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/customer/update-sequence' || pathname === '/api/customer-sequence/update') {
                const body = await getBody();
                const targetId = body.customerId || body.id || body.meterNumber || body.code || url.searchParams.get('id') || url.searchParams.get('meterNumber');
                const seqSys = body.chargeSequence ?? body.sequence ?? body.seqSys;
                const seqMeter = body.meterChargeSequence ?? body.chargeSequenceOnMeter ?? body.sequenceOnMeter ?? body.seqMeter;
                const totalAmt = body.totalRechargeAmount ?? null;
                const unifiedClient = require('./unifiedCardClient');
                const [localRes, liveRes] = await Promise.all([
                    nativeEngine.updateCustomerSequence(targetId, seqSys, seqMeter, { localOnly: true }).catch(() => null),
                    unifiedClient.updateCustomerMeterSequenceLive(targetId, seqSys, seqMeter, totalAmt).catch((e) => ({ success: false, message: e.message }))
                ]);
                const finalRes = (liveRes && liveRes.source === 'primary')
                    ? liveRes
                    : ((liveRes && liveRes.success) ? liveRes : (localRes && localRes.success ? Object.assign({}, localRes, { liveNotice: liveRes?.message || '' }) : (liveRes || localRes)));
                res.writeHead(200);
                res.end(JSON.stringify(finalRes));
                return;
            }

            if (pathname === '/api/charges/sequence-dropdowns' && req.method === 'GET') {
                const maasaraClient = require('./maasaraClient');
                const result = await maasaraClient.getMaasaraSequenceDropdowns();
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/charges/sequence-engineering' && req.method === 'GET') {
                const sec = url.searchParams.get('sectionCode') || url.searchParams.get('sectionId') || '';
                const maasaraClient = require('./maasaraClient');
                const result = await maasaraClient.getMaasaraEngineeringBySection(sec);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/maasara/account-suspend' && req.method === 'POST') {
                const body = await getBody();
                const maasaraClient = require('./maasaraClient');
                const result = await maasaraClient.toggleMaasaraAccountSuspend(body);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/charges/sequence-report') {
                const params = req.method === 'POST' ? await getBody() : {
                    searchQuery: url.searchParams.get('q') || url.searchParams.get('searchQuery') || url.searchParams.get('searchText') || '',
                    searchType: url.searchParams.get('searchType') || '1',
                    page: url.searchParams.get('page') || 1,
                    itemsPerPage: url.searchParams.get('itemsPerPage') || 50,
                    orderSequence: url.searchParams.get('orderSequence') || '',
                    fromDate: url.searchParams.get('fromDate') || '',
                    toDate: url.searchParams.get('toDate') || ''
                };
                const maasaraClient = require('./maasaraClient');
                const result = await maasaraClient.getMaasaraOrderSequenceReport(params);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            // 11.95 Charge Correction APIs (تصحيح الشحنات الموحد: التطبيق الأساسي والمعصرة)
            if (pathname === '/api/charges/last-order' && req.method === 'GET') {
                const q = url.searchParams.get('q') || url.searchParams.get('id') || url.searchParams.get('meterNumber') || '';
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.getChargeCorrectionInfoLive(q);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/charges/correct' || pathname === '/api/charges/rollback' || pathname === '/api/charges/pull' || pathname === '/api/charges/return') {
                const body = await getBody();
                if (!body.action) {
                    if (pathname === '/api/charges/pull') body.action = 'pull';
                    else if (pathname === '/api/charges/return') body.action = 'return_without_card';
                    else if (pathname === '/api/charges/rollback') body.action = 'rollback';
                }
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.executeChargeCorrectionLive(body);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            // 11.96 Citizen Complaints Reports (شكاوى المواطنين من التطبيق الأساسي)
            if (pathname === '/api/reports/complaints-dropdowns' && req.method === 'GET') {
                const unifiedClient = require('./unifiedCardClient');
                const [sectors, customerTypes, placeDescriptions] = await Promise.all([
                    unifiedClient.getSectorsDropdownLive().catch(() => ({ data: [] })),
                    unifiedClient.getCustomerTypesDropdownLive().catch(() => ({ data: [] })),
                    unifiedClient.getPlaceDescsDropdownLive().catch(() => ({ data: [] }))
                ]);
                res.writeHead(200);
                res.end(JSON.stringify({
                    success: true,
                    sectors: sectors?.data || [],
                    customerTypes: customerTypes?.data || [],
                    placeDescriptions: placeDescriptions?.data || []
                }));
                return;
            }

            if (pathname === '/api/reports/complaints-init') {
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.getComplaintsInitDropdownsLive();
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/reports/complaints-cascade') {
                const body = req.method === 'POST' ? await getBody() : Object.fromEntries(url.searchParams.entries());
                const unifiedClient = require('./unifiedCardClient');
                const action = body.action || url.searchParams.get('action') || '';
                const result = await unifiedClient.getComplaintsCascadeDropdownsLive(action, body);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/reports/complaints-pdf' || pathname === '/api/reports/complaints-excel') {
                const body = req.method === 'POST' ? await getBody() : Object.fromEntries(url.searchParams.entries());
                const fmt = pathname.endsWith('excel') ? 'excel' : 'pdf';
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.getCitizenComplaintsReportLive(body, fmt);
                if (result && result.success && result.buffer) {
                    res.writeHead(200, {
                        'Content-Type': result.contentType || (fmt === 'excel' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'application/pdf'),
                        'Content-Disposition': fmt === 'excel'
                            ? "attachment; filename=\"CitizenComplaints.xlsx\"; filename*=UTF-8''%D8%B4%D9%83%D8%A7%D9%88%D9%89%20%D8%A7%D9%84%D9%85%D9%88%D8%A7%D8%B7%D9%86%D9%8A%D9%86.xlsx"
                            : 'inline; filename="CitizenComplaints.pdf"',
                        'Content-Length': result.buffer.length,
                        'Access-Control-Allow-Origin': '*'
                    });
                    res.end(result.buffer);
                    return;
                }
                res.writeHead(200);
                res.end(JSON.stringify({
                    success: false,
                    message: (result && result.message) || 'تعذر استخراج تقرير شكاوى المواطنين من التطبيق الأساسي'
                }));
                return;
            }

            // 11.9b Customer Service / Lost Charges (شكاوى المواطنين - شحنات مفقودة)
            if (pathname === '/api/customer-service/read-card') {
                const body = req.method === 'POST' ? await getBody() : {};
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.readCardForCustomerServiceLive(body);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/customer-service/data') {
                const body = req.method === 'POST' ? await getBody() : {};
                const targetId = body.id || body.customerId || url.searchParams.get('id') || url.searchParams.get('q') || '';
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.getCustomerServiceDataLive(targetId);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/customer-service/max-recover') {
                const body = req.method === 'POST' ? await getBody() : {};
                const diffId = body.id || url.searchParams.get('id') || '';
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.getMaxRecoverAmountLive(diffId);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/customer-service/approve') {
                const body = await getBody();
                const diffId = body.id || url.searchParams.get('id') || '';
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.approveCustomerServiceChargeLive(diffId);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/customer-service/cancel') {
                const body = await getBody();
                const diffId = body.id || url.searchParams.get('id') || '';
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.cancelCustomerServiceChargeLive(diffId);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/customer-service/write-card') {
                const body = await getBody();
                const cid = body.customerId || body.id || '';
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.writeCustomerServiceDifferChargeLive(cid, body);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            // 11.10 Stop Charge API (إيقاف الشحن / تفعيل الشحن للمشترك)
            if (pathname === '/api/customer/stop-charge' || pathname === '/api/customer-stop-charge') {
                const body = await getBody();
                const targetId = body.customerId || body.id || body.meterNumber || body.code || url.searchParams.get('id');
                const isStop = body.isStop !== undefined ? body.isStop : (body.isChargeStop !== undefined ? body.isChargeStop : undefined);
                const reason = body.reason || body.stopChargeReason || '';
                const unifiedClient = require('./unifiedCardClient');
                const liveRes = await unifiedClient.executeCustomerActionLive('stop-charge', Object.assign({}, body, {
                    id: targetId,
                    isChargeStop: isStop,
                    reasonId: body.reasonId || null,
                    notes: body.notes || reason || ''
                })).catch((e) => ({ success: false, message: e.message }));
                if (liveRes && liveRes.success) {
                    await nativeEngine.toggleCustomerStopCharge(targetId, isStop, reason).catch(() => null);
                    res.writeHead(200);
                    res.end(JSON.stringify(liveRes));
                    return;
                }
                const result = await nativeEngine.toggleCustomerStopCharge(targetId, isStop, reason);
                res.writeHead(200);
                res.end(JSON.stringify(liveRes && !liveRes.success && !result?.success ? liveRes : result));
                return;
            }

            // 11.11 Refund / Cancel Charge API (إلغاء واسترجاع الشحنة الموحد: المعصرة + التطبيق الأساسي)
            if (pathname === '/api/customer/cancel-charge/check' && req.method === 'GET') {
                const q = url.searchParams.get('q') || url.searchParams.get('id') || url.searchParams.get('meterNumber') || '';
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.getChargeCorrectionInfoLive(q);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/customer/refund-charge' || pathname === '/api/customer-refund-charge' || pathname === '/api/charges/cancel') {
                const body = await getBody();
                const unifiedClient = require('./unifiedCardClient');
                const target = body.customerId || body.id || body.meterNumber || body.code || body.accountId || '';
                const actionMode = body.action || (body.withCard ? 'cancel_with_card' : 'cancel_without_card');

                let liveRes = null;
                if (target && unifiedClient && typeof unifiedClient.executeChargeCorrectionLive === 'function') {
                    liveRes = await unifiedClient.executeChargeCorrectionLive(Object.assign({}, body, {
                        action: actionMode,
                        reason: body.reason || body.notes || 'إلغاء شحنة بواسطة المستخدم'
                    })).catch((e) => ({ success: false, message: e.message }));
                }

                // If resolved on a live server (Maasara or Primary), do not fall back silently on failure
                if (liveRes && liveRes.source) {
                    if (liveRes.success) {
                        await nativeEngine.refundCustomerCharge(body).catch(() => null);
                    }
                    const outSeq = liveRes.newChargeSequence ?? liveRes.data?.newChargeSequence ?? Math.max(0, Number(body.chargeSequence || 1) - 1);
                    res.writeHead(200);
                    res.end(JSON.stringify(Object.assign({}, liveRes, { newChargeSequence: outSeq })));
                    return;
                }

                const result = await nativeEngine.refundCustomerCharge(body);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            // 11.9 Customer Inquiry & LoadCustomerData (Primary /Customer/GetAllCustomerInquiry & /Customer/LoadCustomerData/:id)
            if (pathname === '/api/customers-inquiry') {
                const body = req.method === 'POST' ? await getBody() : {};
                const result = await nativeEngine.getAllCustomersInquiry(body || {});
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/customer/load-data' || pathname.startsWith('/api/customer/load-data/')) {
                const id = pathname.startsWith('/api/customer/load-data/')
                    ? decodeURIComponent(pathname.replace('/api/customer/load-data/', ''))
                    : (url.searchParams.get('id') || '');
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.loadCustomerInquiryDataLive(id);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            // 12. Customers List & Filter API
            if (pathname === '/api/customers') {
                const body = await getBody();

                // If adding or updating customer
                if (body && (body.name || body.customerName) && !body.paginator && !body.filter) {
                    let customers = [];
                    try {
                        const custFile = path.join(__dirname, 'customers_store.json');
                        if (fs.existsSync(custFile)) {
                            customers = JSON.parse(fs.readFileSync(custFile, 'utf8'));
                        }
                    } catch (e) {
                        console.error('Error reading customers_store.json:', e);
                    }

                    let existingCust = customers.find(c => 
                        (body.id && String(c.id) === String(body.id)) ||
                        (body.code && String(c.code) === String(body.code)) ||
                        (body.meterNumber && String(c.meterNumber) === String(body.meterNumber))
                    );

                    if (existingCust) {
                        Object.assign(existingCust, body);
                        if (body.chargeSequence != null) existingCust.chargeSequence = Number(body.chargeSequence);
                        if (body.meterChargeSequence != null) {
                            existingCust.meterChargeSequence = Number(body.meterChargeSequence);
                            existingCust.sequenceOnMeter = Number(body.meterChargeSequence);
                            existingCust.chargeSequenceOnMeter = Number(body.meterChargeSequence);
                        }
                        existingCust.updatedAt = new Date().toISOString();
                        try {
                            fs.writeFileSync(path.join(__dirname, 'customers_store.json'), JSON.stringify(customers, null, 2), 'utf8');
                        } catch (e) {}

                        // Also sync with card store and MEEDCO if needed
                        if (body.meterChargeSequence != null || body.chargeSequence != null) {
                            await nativeEngine.updateCustomerSequence(
                                existingCust.meterNumber || existingCust.code,
                                existingCust.chargeSequence,
                                existingCust.meterChargeSequence
                            );
                        }

                        res.writeHead(200);
                        res.end(JSON.stringify({ success: true, message: 'تم تحديث بيانات المشترك ومسلسل العداد بنجاح', data: existingCust }));
                        return;
                    }

                    let resolvedCode = String(body.code || '').trim();
                    if (!resolvedCode) {
                        let maxCode = 0n;
                        let padLen = 10;
                        try {
                            const unifiedClient = require('./unifiedCardClient');
                            const seq = await unifiedClient.getNextCustomerSequencePreviewLive();
                            if (seq?.latestCode && /^\d+$/.test(seq.latestCode)) {
                                maxCode = BigInt(seq.latestCode);
                                padLen = seq.latestCode.length;
                            }
                        } catch (_) {}
                        for (const c of customers) {
                            const raw = String(c?.code || '').trim();
                            if (/^\d+$/.test(raw) && BigInt(raw) > maxCode) {
                                maxCode = BigInt(raw);
                                padLen = raw.length;
                            }
                        }
                        resolvedCode = maxCode > 0n ? String(maxCode + 1n).padStart(padLen, '0') : '';
                    }

                    const newCust = {
                        id: 'CUST-' + (resolvedCode || Date.now()),
                        code: resolvedCode,
                        name: body.name || body.customerName,
                        identityNumber: body.identityNumber || body.nationalId || '',
                        nationalId: body.nationalId || body.identityNumber || '',
                        meterNumber: body.meterNumber || '',
                        meterChassisNumber: body.meterNumber || '',
                        address: body.address || '',
                        accountNumberReferenceCustomer: body.accountRefrence || body.accountRef || '',
                        accountRefrence: body.accountRefrence || body.accountRef || '',
                        sectorName: body.sectorName || '',
                        publicAdministrationName: body.publicAdministrationName || '',
                        subAdministrationName: body.subAdministrationName || '',
                        regionName: body.regionName || '',
                        status: body.status || 'متعاقد',
                        customerType: body.customerType || 'صغار مشتركين',
                        activityName: body.activityName || '',
                        chargeSequence: Number(body.chargeSequence) || 1,
                        meterChargeSequence: Number(body.meterChargeSequence || body.chargeSequence) || 1,
                        sequenceOnMeter: Number(body.meterChargeSequence || body.chargeSequence) || 1,
                        contractYear: body.contractYear || String(new Date().getFullYear()),
                        contractNumber: body.contractNumber || '',
                        installationDate: body.installationDate || null
                    };
                    customers.unshift(newCust);
                    try {
                        fs.writeFileSync(path.join(__dirname, 'customers_store.json'), JSON.stringify(customers, null, 2), 'utf8');
                    } catch (e) {}

                    res.writeHead(200);
                    res.end(JSON.stringify({ success: true, message: 'تم تسجيل المشترك بنجاح في المنظومة', data: newCust }));
                    return;
                }

                // Call nativeEngine.getAllCustomers (MEEDCO Live + Authentic Local Store)
                const filter = body?.filter || {
                    meterNumber: url.searchParams.get('meterNumber') || '',
                    customerName: url.searchParams.get('customerName') || '',
                    customerCode: url.searchParams.get('code') || url.searchParams.get('customerCode') || '',
                    identityNumber: url.searchParams.get('identityNumber') || '',
                    contractNumber: url.searchParams.get('contractNumber') || '',
                    contractYear: url.searchParams.get('contractYear') || '',
                    accountRefrence: url.searchParams.get('accountRefrence') || '',
                    status: url.searchParams.get('status') || ''
                };
                const searchTerm = String(body?.searchTerm || url.searchParams.get('q') || url.searchParams.get('searchTerm') || '').trim();
                const page = Number(body?.paginator?.page || url.searchParams.get('page') || 1);
                const pageSize = Number(body?.paginator?.pageSize || url.searchParams.get('pageSize') || 10);
                const sorting = body?.sorting || { column: 'id', direction: 'desc' };

                const result = await nativeEngine.getAllCustomers({
                    filter,
                    paginator: { page, pageSize },
                    sorting,
                    searchTerm
                });

                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            // ==========================================
            // 8. حافظات التوريد (Supply Portfolios Management)
            // ==========================================
            if (pathname === '/api/supply-portfolios') {
                const storePath = path.join(__dirname, 'supply_portfolios_store.json');
                const loadPortfolios = () => {
                    try {
                        if (fs.existsSync(storePath)) {
                            return JSON.parse(fs.readFileSync(storePath, 'utf8')) || [];
                        }
                    } catch (e) {
                        console.error('Error reading supply portfolios store:', e);
                    }
                    return [];
                };

                const savePortfolios = (items) => {
                    try {
                        fs.writeFileSync(storePath, JSON.stringify(items, null, 2), 'utf8');
                        return true;
                    } catch (e) {
                        console.error('Error saving supply portfolios store:', e);
                        return false;
                    }
                };

                // GET: استرجاع جميع الحافظات المحفوظة
                if (req.method === 'GET') {
                    const list = loadPortfolios();
                    res.writeHead(200);
                    res.end(JSON.stringify({ success: true, data: list }));
                    return;
                }

                // POST: حفظ أو تعديل حافظة توريد جديدة
                if (req.method === 'POST') {
                    const body = await getBody();
                    if (!body || !body.portfolioNumber) {
                        res.writeHead(400);
                        res.end(JSON.stringify({ success: false, message: 'رقم الحافظة والبيانات الأساسية مطلوبة' }));
                        return;
                    }

                    const list = loadPortfolios();
                    const portfolioId = body.id || ('SP-' + Date.now());
                    const existingIdx = list.findIndex(p => p.id === portfolioId || p.portfolioNumber === body.portfolioNumber);

                    const newPortfolio = {
                        id: portfolioId,
                        portfolioNumber: body.portfolioNumber,
                        date: body.date || new Date().toISOString().split('T')[0],
                        time: body.time || new Date().toTimeString().split(' ')[0].substring(0, 5),
                        userName: body.userName || 'محمود سعيد محمود شرق',
                        branch: body.branch || 'هندسة بنى مزار شرق',
                        shift: body.shift || 'الوردية الصباحية',
                        denominations: body.denominations || {
                            d200: 0,
                            d100: 0,
                            d50: 0,
                            d20: 0,
                            d10: 0,
                            d5: 0,
                            coins: 0
                        },
                        totalCash: Number(body.totalCash || 0),
                        totalBillsCount: Number(body.totalBillsCount || 0),
                        tafqeetText: body.tafqeetText || '',
                        systems: body.systems || {
                            unified: 0,
                            iskra: 0,
                            maasara: 0,
                            other: 0
                        },
                        totalSystems: Number(body.totalSystems || 0),
                        difference: Number(body.difference || 0),
                        status: body.status || 'matched', // matched | deficit | surplus
                        notes: body.notes || '',
                        createdAt: body.createdAt || new Date().toISOString()
                    };

                    if (existingIdx >= 0) {
                        list[existingIdx] = newPortfolio;
                    } else {
                        list.unshift(newPortfolio);
                    }

                    savePortfolios(list);
                    try { global.__spUsersScopeMemCache?.clear?.(); } catch (_) {}
                    try { void require('./meedcoAdminEngine').syncPortfolioIntoSupplyStorage(newPortfolio, 'upsert').catch(() => {}); } catch (_) {}

                    res.writeHead(200);
                    res.end(JSON.stringify({
                        success: true,
                        message: 'تم حفظ حافظة التوريد بنجاح في السجل والأرشيف',
                        data: newPortfolio
                    }));
                    return;
                }

                // DELETE: حذف حافظة توريد
                if (req.method === 'DELETE') {
                    const body = await getBody();
                    const targetId = url.searchParams.get('id') || body.id || url.searchParams.get('portfolioNumber') || body.portfolioNumber;
                    if (!targetId) {
                        res.writeHead(400);
                        res.end(JSON.stringify({ success: false, message: 'معرف الحافظة مطلوب للحذف' }));
                        return;
                    }

                    let list = loadPortfolios();
                    const initialLen = list.length;
                    list = list.filter(p => p.id !== targetId && p.portfolioNumber !== targetId);

                    if (list.length === initialLen) {
                        res.writeHead(404);
                        res.end(JSON.stringify({ success: false, message: 'لم يتم العثور على الحافظة المطلوبة' }));
                        return;
                    }

                    savePortfolios(list);
                    try { global.__spUsersScopeMemCache?.clear?.(); } catch (_) {}
                    try { void require('./meedcoAdminEngine').syncPortfolioIntoSupplyStorage({ id: targetId, portfolioNumber: targetId }, 'delete').catch(() => {}); } catch (_) {}
                    res.writeHead(200);
                    res.end(JSON.stringify({ success: true, message: 'تم حذف حافظة التوريد بنجاح من الأرشيف' }));
                    return;
                }
            }

            // 8.1 استرجاع وتحديث قائمة المستخدمين والمحصلين من البرامج والمنظومة الموحدة بناءً على تسجيل الدخول
            if (pathname === '/api/supply-portfolios/users') {
                const cachePath = path.join(__dirname, 'meedco_users_cache.json');
                const metaPath = path.join(__dirname, 'meedco_users_cache_meta.json');
                const initialDataPath = path.join(__dirname, 'initial_data.json');
                const meedcoCfgPath = path.join(__dirname, 'meedco_config.json');
                const unifiedClient = require('./unifiedCardClient');
                const cfg = unifiedClient.getMeedcoConfig() || {};
                const reqSectorName = url.searchParams.get('sectorName') || '';
                const reqBranchName = url.searchParams.get('branchName') || url.searchParams.get('subAdminName') || '';
                const forceSync = req.method === 'POST' || url.searchParams.get('forceSync') === 'true';

                const cfgPubId = cfg.publicAdministrationId ?? cfg.publicAdminId ?? null;
                const cfgSubId = cfg.subAdministrationId ?? cfg.subAdminId ?? null;
                const resolvedScope = (reqBranchName || (reqSectorName && reqSectorName !== 'all'))
                    ? resolveMeedcoHierarchyScope({ sectorName: reqSectorName, subAdminName: reqBranchName })
                    : { sectorId: cfg.sectorId || null, publicAdminIds: cfgPubId ? [cfgPubId] : [], subAdminIds: cfgSubId ? [cfgSubId] : [] };

                const targetSectorIds = resolvedScope.sectorId ? [resolvedScope.sectorId] : (cfg.sectorId ? [cfg.sectorId] : []);
                const targetPubIds = (resolvedScope.publicAdminIds && resolvedScope.publicAdminIds.length > 0) ? resolvedScope.publicAdminIds : (cfgPubId ? [cfgPubId] : []);
                const targetSubIds = (resolvedScope.subAdminIds && resolvedScope.subAdminIds.length > 0) ? resolvedScope.subAdminIds : (cfgSubId ? [cfgSubId] : []);
                const targetScopeKey = `${targetSectorIds.join(',') || 'all'}__${targetPubIds.join(',') || 'all'}__${targetSubIds.join(',') || 'all'}`;

                if (!global.__spUsersScopeMemCache) global.__spUsersScopeMemCache = new Map();
                const memHit = !forceSync ? global.__spUsersScopeMemCache.get(targetScopeKey) : null;
                if (memHit && (Date.now() - memHit.ts) < 60 * 1000 && Array.isArray(memHit.data) && memHit.data.length > 0) {
                    setImmediate(() => {
                        try { require('./reportSyncService').prewarmDailyProgramsCache(cfg.userName || cfg.username || 'default'); } catch (_) {}
                    });
                    res.writeHead(200);
                    res.end(JSON.stringify({
                        success: true,
                        scopeKey: targetScopeKey,
                        fromMemCache: true,
                        message: `تم جلب ${memHit.data.length} مستخدم مطابق لتسجيل الدخول بنجاح`,
                        count: memHit.data.length,
                        data: memHit.data
                    }));
                    return;
                }

                const isDefaultActiveCfgScope = (!reqBranchName && !reqSectorName)
                    || (targetSectorIds[0] === cfg.sectorId && (!targetSubIds.length || targetSubIds.includes(cfgSubId)));

                const buildCombinedUsersList = (meedcoUsersList = []) => {
                    const usersMap = new Map();
                    const upsertUser = (rawName, userObj) => {
                        const name = String(rawName || '').trim().replace(/\s+/g, ' ');
                        const normKey = normalizeMeedcoOrgText(name);
                        if (normKey && !usersMap.has(normKey)) {
                            usersMap.set(normKey, { ...userObj, name });
                        }
                    };

                    // 1. مستخدمو المنظومة الموحدة ومحصلو تقارير المبيعات للفرع/القطاع النشط
                    (meedcoUsersList || []).forEach(u => {
                        upsertUser(u.name, { id: u.id, source: 'المنظومة الموحدة' });
                    });

                    // 2. مستخدم جلسة المنظومة الحالي (إن طابق النطاق أو لم تُحدد إدارة مخصصة)
                    try {
                        if (fs.existsSync(meedcoCfgPath)) {
                            const diskCfg = JSON.parse(fs.readFileSync(meedcoCfgPath, 'utf8'));
                            const activeUser = (diskCfg.username || diskCfg.userName || '').trim();
                            const sameBranch = !reqBranchName || orgNamesMatch(diskCfg.subAdminName || diskCfg.rechargeCenterName || '', reqBranchName);
                            if (activeUser && sameBranch) {
                                upsertUser(activeUser, { id: 'meedco-active', source: 'المستخدم الحالي (المنظومة الموحدة)' });
                            }
                        }
                    } catch (e) {}

                    // 3. مستخدمو النظام المحلي المطابقون للفرع والقطاع النشط دون خلط فروع أخرى
                    try {
                        if (fs.existsSync(initialDataPath)) {
                            const init = JSON.parse(fs.readFileSync(initialDataPath, 'utf8'));
                            (init.users || []).forEach(u => {
                                const name = (u.fullName || u.username || '').trim();
                                const uBr = (u.subAdmin || u.branch || '').trim();
                                const matchesBr = !reqBranchName || (uBr && uBr !== 'all' && orgNamesMatch(uBr, reqBranchName));
                                if (name && matchesBr) {
                                    upsertUser(name, { id: 'local-' + (u.id || u.username), source: 'مستخدمي النظام المحلي' });
                                }
                            });
                        }
                    } catch (e) {}

                    // 4. المحصلون المحفوظون في الحافظات السابقة لنفس الفرع
                    try {
                        const storePath = path.join(__dirname, 'supply_portfolios_store.json');
                        if (fs.existsSync(storePath)) {
                            const ports = JSON.parse(fs.readFileSync(storePath, 'utf8')) || [];
                            ports.forEach(p => {
                                const name = (p.userName || '').trim();
                                const matchesBr = !reqBranchName || (p.branch && p.branch !== 'all' && orgNamesMatch(p.branch, reqBranchName));
                                if (name && matchesBr) {
                                    upsertUser(name, { id: 'sp-' + name, source: 'سجل الحافظات' });
                                }
                            });
                        }
                    } catch (e) {}

                    // 5. محصلو تقارير المنظومة والمعصرة المحفوظون بالكاش للفرع النشط
                    if (isDefaultActiveCfgScope) {
                        try {
                            const cacheDir = path.join(__dirname, 'reports_cache');
                            if (fs.existsSync(cacheDir)) {
                                const recentFiles = fs.readdirSync(cacheDir)
                                    .filter(f => /^(meedco|maasara)_\d{4}-\d{2}-\d{2}.*\.json$/.test(f))
                                    .map(f => ({ f, m: fs.statSync(path.join(cacheDir, f)).mtimeMs }))
                                    .sort((a, b) => b.m - a.m)
                                    .slice(0, 5);
                                recentFiles.forEach(({ f }) => {
                                    try {
                                        const data = JSON.parse(fs.readFileSync(path.join(cacheDir, f), 'utf8'));
                                        (data?.users || []).forEach(u => {
                                            if (u?.userName) upsertUser(u.userName, { id: 'rep-' + u.userName, source: 'المنظومة الموحدة' });
                                        });
                                    } catch (_) {}
                                });
                            }
                        } catch (_) {}
                    }

                    return Array.from(usersMap.values());
                };

                try {
                    let cachedMainMeta = null;
                    try {
                        if (fs.existsSync(metaPath)) {
                            cachedMainMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
                        }
                    } catch (_) {}

                    let syncedUsers = [];
                    if (!forceSync && isDefaultActiveCfgScope && cachedMainMeta?.cacheVersion === MEEDCO_USERS_CACHE_VERSION && cachedMainMeta?.scopeKey === targetScopeKey && fs.existsSync(cachePath)) {
                        try {
                            syncedUsers = JSON.parse(fs.readFileSync(cachePath, 'utf8')) || [];
                        } catch (_) { syncedUsers = []; }
                    }

                    if (forceSync || syncedUsers.length === 0) {
                        const fetched = await fetchMeedcoUsersForScope({
                            sectorIds: targetSectorIds,
                            publicAdminIds: targetPubIds,
                            subAdminIds: targetSubIds,
                            forceSync,
                            cacheToMain: isDefaultActiveCfgScope
                        });
                        syncedUsers = fetched.users || [];
                    }

                    if (syncedUsers.length === 0 && isDefaultActiveCfgScope && fs.existsSync(cachePath)) {
                        try {
                            syncedUsers = JSON.parse(fs.readFileSync(cachePath, 'utf8')) || [];
                        } catch (_) {}
                    }

                    const finalList = buildCombinedUsersList(syncedUsers);
                    if (finalList.length > 0) {
                        global.__spUsersScopeMemCache.set(targetScopeKey, { ts: Date.now(), data: finalList });
                    }
                    setImmediate(() => {
                        try { require('./reportSyncService').prewarmDailyProgramsCache(cfg.userName || cfg.username || 'default'); } catch (_) {}
                    });
                    res.writeHead(200);
                    res.end(JSON.stringify({
                        success: true,
                        scopeKey: targetScopeKey,
                        message: `تم جلب ${finalList.length} مستخدم مطابق لتسجيل الدخول بنجاح`,
                        count: finalList.length,
                        data: finalList
                    }));
                } catch (e) {
                    let diskFallback = [];
                    try { if (fs.existsSync(cachePath)) diskFallback = JSON.parse(fs.readFileSync(cachePath, 'utf8')) || []; } catch (_) {}
                    const fallbackUsers = buildCombinedUsersList(diskFallback);
                    res.writeHead(200);
                    res.end(JSON.stringify({
                        success: true,
                        message: 'تم تحميل المستخدمين من الذاكرة المحلية: ' + e.message,
                        count: fallbackUsers.length,
                        data: fallbackUsers
                    }));
                }
                return;
            }

            // 8.2 جلب مبالغ وعدد شحنات البرامج لمستخدم معين في تاريخ محدد أو نطاق تاريخي
            if (pathname === '/api/reports/user-programs') {
                const reportSync = require('./reportSyncService');
                const date = url.searchParams.get('date') || url.searchParams.get('from') || new Date().toISOString().slice(0, 10);
                const toDate = url.searchParams.get('toDate') || url.searchParams.get('to') || date;
                const userName = url.searchParams.get('user') || '';
                const todayOnly = url.searchParams.get('todayOnly') === 'true' || url.searchParams.get('filterToday') === 'true';
                const forceSync = url.searchParams.get('forceSync') === 'true';
                const preferCache = url.searchParams.get('preferCache') === 'true';
                const cacheOnly = url.searchParams.get('cacheOnly') === 'true' || url.searchParams.get('cacheOnly') === '1';
                try {
                    const data = await reportSync.getUserDailyPrograms(date, userName, toDate, todayOnly, { forceSync, preferCache, cacheOnly });
                    res.writeHead(200);
                    res.end(JSON.stringify({ success: true, data }));
                } catch (e) {
                    res.writeHead(500);
                    res.end(JSON.stringify({ success: false, message: e.message }));
                }
                return;
            }

            // 8.3 جلب التقرير الشامل والمفصل لجميع المستخدمين والبرامج مع الشحنات والمطابقة
            if (pathname === '/api/reports/comprehensive-daily') {
                const reportSync = require('./reportSyncService');
                const fromDate = url.searchParams.get('from') || url.searchParams.get('fromDate') || url.searchParams.get('date') || new Date().toISOString().slice(0, 10);
                const toDate = url.searchParams.get('to') || url.searchParams.get('toDate') || fromDate;
                const branch = url.searchParams.get('branch') || '';
                try {
                    const data = await reportSync.getComprehensiveDailyReport(fromDate, toDate, branch);
                    res.writeHead(200);
                    res.end(JSON.stringify({ success: true, data }));
                } catch (e) {
                    res.writeHead(500);
                    res.end(JSON.stringify({ success: false, message: e.message }));
                }
                return;
            }

            // 8.3b جلب التقرير الشامل من الـ cache المحلي فوراً (بدون انتظار الاتصال بالمنظومة)
            if (pathname === '/api/reports/comprehensive-cache') {
                const reportSync = require('./reportSyncService');
                const fromDate = url.searchParams.get('from') || url.searchParams.get('fromDate') || url.searchParams.get('date') || new Date().toISOString().slice(0, 10);
                const toDate = url.searchParams.get('to') || url.searchParams.get('toDate') || fromDate;
                const branch = url.searchParams.get('branch') || '';
                const cached = reportSync.getComprehensiveReportFromCache(fromDate, toDate, branch);
                if (cached) {
                    res.writeHead(200);
                    res.end(JSON.stringify({ success: true, data: cached, fromCache: true }));
                } else {
                    res.writeHead(200);
                    res.end(JSON.stringify({ success: false, message: 'لا يوجد cache محفوظ لهذه الفترة' }));
                }
                return;
            }

            // 8.4 رفع واستيراد ملف مبيعات برنامج المعصرة Excel (.xlsx) مباشرة
            if (pathname === '/api/reports/upload-maasara' && req.method === 'POST') {
                const body = await getBody();
                const fileName = body.fileName || `maasara_${Date.now()}.xlsx`;
                const fileBase64 = body.fileBase64 || body.fileData || '';
                const targetDate = body.date || '';

                if (!fileBase64) {
                    res.writeHead(400);
                    res.end(JSON.stringify({ success: false, message: 'بيانات الملف غير موجودة' }));
                    return;
                }

                try {
                    const cacheDir = path.join(__dirname, 'reports_cache');
                    if (!fs.existsSync(cacheDir)) fs.mkdirSync(cacheDir, { recursive: true });
                    
                    const safeName = fileName.replace(/[^a-zA-Z0-9_\u0600-\u06FF\.\-\(\)]/g, '_');
                    const targetPath = path.join(cacheDir, `maasara_uploaded_${Date.now()}_${safeName}`);
                    const fileBuffer = Buffer.from(fileBase64, 'base64');
                    fs.writeFileSync(targetPath, fileBuffer);

                    // Also copy to Downloads if possible
                    try {
                        const downloadsDir = path.join(process.env.USERPROFILE || 'C:\\Users\\AL-Motahida', 'Downloads');
                        if (fs.existsSync(downloadsDir)) {
                            fs.writeFileSync(path.join(downloadsDir, safeName), fileBuffer);
                        }
                    } catch (e) {}

                    // Run parser immediately
                    const scriptPath = path.join(__dirname, 'parse_maasara_excel.py');
                    const { execFile } = require('child_process');
                    const parseRes = await new Promise((resolve) => {
                        execFile('python', [scriptPath, targetPath, targetDate], { maxBuffer: 1024 * 1024 * 30, encoding: 'utf8' }, (err, stdout) => {
                            if (err) return resolve({ success: false, error: err.message });
                            try { resolve(JSON.parse(stdout)); } catch (e) { resolve({ success: false, error: 'Invalid parser JSON' }); }
                        });
                    });

                    res.writeHead(200);
                    res.end(JSON.stringify({
                        success: true,
                        message: 'تم استيراد وتحليل تقرير مبيعات المعصرة بنجاح',
                        data: parseRes
                    }));
                } catch (e) {
                    res.writeHead(500);
                    res.end(JSON.stringify({ success: false, message: 'خطأ في معالجة الملف: ' + e.message }));
                }
                return;
            }

            // 8.5 استقبال وحفظ تقرير المعصرة الحي المباشر من المتصفح بدون أي اتصال خارجي بالسيرفر
            if (pathname === '/api/reports/maasara-live' && req.method === 'POST') {
                const body = await getBody();
                const htmlContent = body.html || body.content || '';
                const directUsers = body.users || body.data;
                const targetDate = body.date || new Date().toISOString().slice(0, 10);

                const cacheDir = path.join(__dirname, 'reports_cache');
                if (!fs.existsSync(cacheDir)) fs.mkdirSync(cacheDir, { recursive: true });

                let parsedResult = null;

                if (Array.isArray(directUsers) && directUsers.length > 0) {
                    parsedResult = {
                        success: true,
                        source: 'Maasara Live Browser',
                        targetDate,
                        totalAmount: directUsers.reduce((s, u) => s + Number(u.amount || 0), 0),
                        totalCount: directUsers.reduce((s, u) => s + Number(u.count || 0), 0),
                        usersCount: directUsers.length,
                        users: directUsers
                    };
                } else if (htmlContent) {
                    const tempHtmlPath = path.join(cacheDir, `temp_maasara_${Date.now()}.html`);
                    fs.writeFileSync(tempHtmlPath, htmlContent, 'utf8');

                    const scriptPath = path.join(__dirname, 'parse_maasara_html.py');
                    const { execFile } = require('child_process');
                    parsedResult = await new Promise((resolve) => {
                        execFile('python', [scriptPath, tempHtmlPath, targetDate], { maxBuffer: 1024 * 1024 * 30, encoding: 'utf8' }, (err, stdout) => {
                            try { fs.unlinkSync(tempHtmlPath); } catch (e) {}
                            if (err) return resolve({ success: false, error: err.message });
                            try { resolve(JSON.parse(stdout)); } catch (e) { resolve({ success: false, error: 'JSON parse error' }); }
                        });
                    });
                }

                if (parsedResult && parsedResult.success) {
                    const liveCacheFile = path.join(cacheDir, `maasara_live_${targetDate}.json`);
                    const generalCacheFile = path.join(cacheDir, `maasara_${targetDate}.json`);
                    fs.writeFileSync(liveCacheFile, JSON.stringify(parsedResult, null, 2), 'utf8');
                    fs.writeFileSync(generalCacheFile, JSON.stringify(parsedResult, null, 2), 'utf8');

                    res.writeHead(200);
                    res.end(JSON.stringify({
                        success: true,
                        message: `تم استلام ومزامنة ${parsedResult.usersCount || 0} مستخدم بإجمالي ${(parsedResult.totalAmount || 0).toLocaleString()} ج.م بنجاح`,
                        data: parsedResult
                    }));
                } else {
                    res.writeHead(400);
                    res.end(JSON.stringify({
                        success: false,
                        message: 'تعذر استخراج البيانات من الصفحة: ' + ((parsedResult && parsedResult.error) || 'محتوى فارغ')
                    }));
                }
                return;
            }

            // ================================================================
            // 12. تقارير الموحد (MEEDCO Report Portal: 9 أقسام / 104 تقارير)
            // ================================================================
            if (pathname === '/api/unified-reports/catalog' && req.method === 'GET') {
                const unifiedClient = require('./unifiedCardClient');
                const catalog = unifiedClient.loadUnifiedReportsCatalog();
                res.writeHead(200);
                res.end(JSON.stringify({ success: true, categories: catalog }));
                return;
            }

            if (pathname === '/api/unified-reports/dropdown') {
                const body = req.method === 'POST' ? await getBody() : {};
                const source = url.searchParams.get('source') || body.source || '';
                const params = Object.assign({}, Object.fromEntries(url.searchParams.entries()), body.params || body);
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.getUnifiedReportDropdownLive(source, params);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/unified-reports/completed' && req.method === 'GET') {
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.getUnifiedCompletedReportsLive();
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/unified-reports/file-password' && req.method === 'GET') {
                const requestId = url.searchParams.get('requestId') || '';
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.getUnifiedReportFilePasswordLive(requestId);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/unified-reports/download' && req.method === 'GET') {
                const fileUrl = url.searchParams.get('url') || '';
                const asBlob = url.searchParams.get('asBlob') === '1';
                const disposition = url.searchParams.get('disposition') === 'attachment' ? 'attachment' : 'inline';
                const filename = (url.searchParams.get('filename') || 'report.pdf').replace(/[^\w.\- ]+/g, '_');
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.proxyDownloadUnifiedReportUrlLive(fileUrl);
                if (result && result.success && result.buffer) {
                    const isPdf = filename.toLowerCase().endsWith('.pdf') || result.buffer.slice(0, 5).toString('ascii') === '%PDF-';
                    if (asBlob) {
                        res.writeHead(200, {
                            'Content-Type': 'application/octet-stream',
                            'Content-Length': result.buffer.length,
                            'Cache-Control': 'private, max-age=300',
                            'Access-Control-Allow-Origin': '*'
                        });
                        res.end(result.buffer);
                        return;
                    }
                    const contentType = (disposition === 'inline' && isPdf)
                        ? 'application/pdf'
                        : (result.contentType || (isPdf ? 'application/pdf' : 'application/octet-stream'));
                    res.writeHead(200, {
                        'Content-Type': contentType,
                        'Content-Disposition': `${disposition}; filename="${filename}"`,
                        'Content-Length': result.buffer.length,
                        'Cache-Control': 'private, max-age=300',
                        'Access-Control-Allow-Origin': '*'
                    });
                    res.end(result.buffer);
                } else {
                    res.writeHead(400);
                    res.end(JSON.stringify({ success: false, message: result?.message || 'تعذر تنزيل التقرير' }));
                }
                return;
            }

            const renderPdfTabHtml = (titleText, fetchBinaryPath) => {
                const safeTitle = String(titleText || 'عرض التقرير').replace(/[<>&"]/g, '');
                return `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="UTF-8"><title>${safeTitle}</title><style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#1e293b;font-family:Segoe UI,Tahoma,sans-serif;color:#fff;}#msg{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;font-size:1.1rem;font-weight:700;}iframe{position:fixed;inset:0;width:100%;height:100%;border:none;display:none;background:#525659;}</style></head><body><div id="msg">جاري فتح التقرير للعرض...</div><iframe id="v"></iframe><script>(async()=>{try{const r=await fetch(${JSON.stringify(fetchBinaryPath)});if(!r.ok)throw new Error('HTTP '+r.status);const ab=await r.arrayBuffer();const b=new Blob([ab],{type:'application/pdf'});const u=URL.createObjectURL(b);const f=document.getElementById('v');f.src=u;f.style.display='block';document.getElementById('msg').style.display='none';}catch(e){document.getElementById('msg').textContent='تعذر عرض التقرير: '+e.message;}})();</script></body></html>`;
            };

            if (pathname === '/api/unified-reports/view-remote' && req.method === 'GET') {
                const fileUrl = url.searchParams.get('url') || '';
                const title = url.searchParams.get('title') || 'عرض التقرير';
                const html = renderPdfTabHtml(title, `/api/unified-reports/download?asBlob=1&url=${encodeURIComponent(fileUrl)}`);
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end(html);
                return;
            }

            if (pathname.startsWith('/api/unified-reports/raw/') && req.method === 'GET') {
                const tokenKey = decodeURIComponent(pathname.slice('/api/unified-reports/raw/'.length));
                global.__urCachedViewPdfs = global.__urCachedViewPdfs || new Map();
                const entry = global.__urCachedViewPdfs.get(tokenKey);
                if (entry && entry.buffer && (Date.now() - entry.ts < 15 * 60 * 1000)) {
                    res.writeHead(200, {
                        'Content-Type': 'application/octet-stream',
                        'Content-Length': entry.buffer.length,
                        'Cache-Control': 'private, max-age=300',
                        'Access-Control-Allow-Origin': '*'
                    });
                    res.end(entry.buffer);
                } else {
                    res.writeHead(404);
                    res.end('Expired');
                }
                return;
            }

            if (pathname.startsWith('/api/unified-reports/view/') && req.method === 'GET') {
                const tokenKey = decodeURIComponent(pathname.slice('/api/unified-reports/view/'.length)).replace(/\.pdf$/i, '');
                global.__urCachedViewPdfs = global.__urCachedViewPdfs || new Map();
                const entry = global.__urCachedViewPdfs.get(tokenKey);
                if (entry && entry.buffer && (Date.now() - entry.ts < 15 * 60 * 1000)) {
                    const html = renderPdfTabHtml(entry.title || entry.filename || 'عرض التقرير', `/api/unified-reports/raw/${encodeURIComponent(tokenKey)}`);
                    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                    res.end(html);
                } else {
                    res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
                    res.end('<h3 dir="rtl" style="font-family:sans-serif;text-align:center;margin-top:40px;">انتهت صلاحية رابط العرض أو التقرير غير موجود. يرجى إعادة طلب العرض من التطبيق.</h3>');
                }
                return;
            }

            if (pathname === '/api/unified-reports/run' && req.method === 'POST') {
                const body = await getBody();
                const unifiedClient = require('./unifiedCardClient');
                const result = await unifiedClient.executeUnifiedReportLive(body || {});
                if (result && result.success && result.mode === 'binary' && result.buffer) {
                    const fname = String(result.filename || 'report.pdf').replace(/[^\w.\-]+/g, '_');
                    const isInline = (body?.disposition !== 'attachment') && fname.endsWith('.pdf');
                    if (body?.returnViewUrl && isInline) {
                        global.__urCachedViewPdfs = global.__urCachedViewPdfs || new Map();
                        const viewToken = 'ur_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 9);
                        global.__urCachedViewPdfs.set(viewToken, {
                            buffer: result.buffer,
                            contentType: 'application/pdf',
                            filename: fname,
                            title: body?.reportTitle || fname,
                            ts: Date.now()
                        });
                        if (global.__urCachedViewPdfs.size > 30) {
                            const oldest = global.__urCachedViewPdfs.keys().next().value;
                            if (oldest) global.__urCachedViewPdfs.delete(oldest);
                        }
                        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                        res.end(JSON.stringify({
                            success: true,
                            mode: 'view_url',
                            viewUrl: `http://127.0.0.1:${port}/api/unified-reports/view/${viewToken}`,
                            filename: fname
                        }));
                        return;
                    }
                    res.writeHead(200, {
                        'Content-Type': result.contentType || 'application/pdf',
                        'Content-Disposition': `${isInline ? 'inline' : 'attachment'}; filename="${fname}"`,
                        'Content-Length': result.buffer.length,
                        'Access-Control-Allow-Origin': '*',
                        'Access-Control-Expose-Headers': 'Content-Disposition, Content-Type'
                    });
                    res.end(result.buffer);
                } else if (result && result.success && result.mode === 'async_queued') {
                    res.writeHead(202, { 'Content-Type': 'application/json; charset=utf-8' });
                    res.end(JSON.stringify(result));
                } else {
                    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
                    res.end(JSON.stringify(result || { success: false, message: 'تعذر إنشاء التقرير' }));
                }
                return;
            }

            // ================================================================
            // 13. بوابة الإدارة الشاملة MEEDCO Admin & Card Tools & Bulk Import
            // ================================================================
            if (pathname === '/api/meedco-admin/catalog' && req.method === 'GET') {
                const adminEngine = require('./meedcoAdminEngine');
                const mods = Object.entries(adminEngine.MODULES).map(([key, def]) => ({
                    key,
                    title: def.title,
                    category: def.category,
                    singleton: Boolean(def.singleton),
                    readOnly: Boolean(def.readOnly),
                    hasToggle: Boolean(def.toggle),
                    columns: def.columns,
                    fields: def.fields
                }));
                const bulkTargets = Object.entries(adminEngine.BULK_TARGETS).map(([key, cfg]) => ({
                    key,
                    title: cfg.title,
                    path: cfg.path,
                    sampleCols: cfg.sampleCols
                }));
                res.writeHead(200);
                res.end(JSON.stringify({ success: true, modules: mods, bulkTargets }));
                return;
            }

            if (pathname === '/api/meedco-admin/lookups' && req.method === 'GET') {
                const adminEngine = require('./meedcoAdminEngine');
                const force = url.searchParams.get('refresh') === '1';
                const lookups = await adminEngine.getAllLookups(force);
                res.writeHead(200);
                res.end(JSON.stringify({ success: true, data: lookups }));
                return;
            }

            if (pathname === '/api/meedco-admin/sync-pending' && req.method === 'POST') {
                const adminEngine = require('./meedcoAdminEngine');
                const result = await adminEngine.syncPendingToMeedco();
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }
            if (pathname === '/api/meedco-admin/supply-storage/sync-all' && req.method === 'POST') {
                const body = await getBody();
                const adminEngine = require('./meedcoAdminEngine');
                const result = await adminEngine.syncAllCentralTreasurySupplies(body || {});
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }
            if (pathname === '/api/meedco-admin/supply-storage/required-amount' && req.method === 'POST') {
                const body = await getBody();
                const adminEngine = require('./meedcoAdminEngine');
                const result = await adminEngine.querySupplyRequiredAmountLive(body || {});
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }
            if (pathname === '/api/meedco-admin/meter-prices/live-query' && req.method === 'POST') {
                const body = await getBody();
                const adminEngine = require('./meedcoAdminEngine');
                const result = await adminEngine.queryLiveMeterInitialCharge(body || {});
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }
            if (pathname === '/api/meedco-admin/meter-logs/by-meter' && req.method === 'GET') {
                const adminEngine = require('./meedcoAdminEngine');
                const q = url.searchParams.get('query') || url.searchParams.get('meterNumber') || '';
                const result = await adminEngine.queryLiveMeterLogs(q);
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/meedco-admin/bulk-import' && req.method === 'POST') {
                const adminEngine = require('./meedcoAdminEngine');
                const body = await getBody();
                const result = await adminEngine.handleBulkImport(body?.targetKey, body?.rows, body || {});
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname.startsWith('/api/meedco-admin/module/')) {
                const adminEngine = require('./meedcoAdminEngine');
                const rest = pathname.slice('/api/meedco-admin/module/'.length);
                const parts = rest.split('/').filter(Boolean);
                const modKey = decodeURIComponent(parts[0] || '');
                if (parts[1] === 'toggle' && req.method === 'POST') {
                    const body = await getBody();
                    const result = await adminEngine.toggleModuleItem(modKey, body?.id || parts[2] || '');
                    res.writeHead(200);
                    res.end(JSON.stringify(result));
                    return;
                }
                if (req.method === 'GET') {
                    const force = url.searchParams.get('refresh') === '1';
                    const from = url.searchParams.get('from') || '';
                    const to = url.searchParams.get('to') || '';
                    const result = await adminEngine.getModuleData(modKey, { force, from, to });
                    res.writeHead(200);
                    res.end(JSON.stringify(result));
                    return;
                }
                if (req.method === 'POST') {
                    const body = await getBody();
                    const result = await adminEngine.createModuleItem(modKey, body);
                    res.writeHead(200);
                    res.end(JSON.stringify(result));
                    return;
                }
                if (req.method === 'PUT') {
                    const body = await getBody();
                    const result = await adminEngine.updateModuleItem(modKey, body);
                    res.writeHead(200);
                    res.end(JSON.stringify(result));
                    return;
                }
                if (req.method === 'DELETE') {
                    const body = await getBody().catch(() => ({}));
                    const id = url.searchParams.get('id') || body?.id || parts[1] || '';
                    const result = await adminEngine.deleteModuleItem(modKey, id);
                    res.writeHead(200);
                    res.end(JSON.stringify(result));
                    return;
                }
            }

            if (pathname === '/api/cards/detect' && (req.method === 'POST' || req.method === 'GET')) {
                const adminEngine = require('./meedcoAdminEngine');
                const result = await adminEngine.handleCardDetectAndInfo();
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/cards/update-card' && req.method === 'POST') {
                const adminEngine = require('./meedcoAdminEngine');
                const body = await getBody();
                const result = await adminEngine.handleUpdateOrUpgradeCard({ ...(body || {}), mode: 'update' });
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/cards/upgrade-g1' && req.method === 'POST') {
                const adminEngine = require('./meedcoAdminEngine');
                const body = await getBody();
                const result = await adminEngine.handleUpdateOrUpgradeCard({ ...(body || {}), mode: 'upgrade_g1' });
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            if (pathname === '/api/cards/meter-read' && req.method === 'POST') {
                const adminEngine = require('./meedcoAdminEngine');
                const body = await getBody();
                const result = await adminEngine.handleMeterReadQuery(body || {});
                res.writeHead(200);
                res.end(JSON.stringify(result));
                return;
            }

            // 404
            res.writeHead(404);
            res.end(JSON.stringify({ success: false, message: 'Not found: ' + pathname }));

        } catch (err) {
            console.error('[InternalServer] Error processing request:', err);
            res.writeHead(500);
            res.end(JSON.stringify({ success: false, message: 'Internal server error: ' + err.message }));
        }
        });
    });

    server.requestTimeout = 300000;
    server.headersTimeout = 60000;

    server.on('error', (err) => {
        if (err.code === 'EADDRINUSE') {
            console.error(`[InternalServer] Port ${port} is already in use; no other process was terminated.`);
        } else {
            console.error('[InternalServer] Server error:', err);
        }
    });

    server.listen(port, '127.0.0.1', () => {
        console.log(`[InternalServer] Standalone Native Card Server running on http://127.0.0.1:${port}`);

        // تجديد جلسة المنظومة تلقائياً بعد 2 ثانية من بدء التشغيل
        // (يضمن توفر البيانات فور فتح التطبيق بعد النوم أو إعادة التشغيل)
        setTimeout(async () => {
            try {
                const unifiedClient = require('./unifiedCardClient');
                const status = await unifiedClient.getMeedcoStatus();
                if (status && status.connected) {
                    console.log('[InternalServer] جلسة المنظومة نشطة من المتصفح ✓ (' + (status.user || '') + ')');
                } else {
                    console.log('[InternalServer] لم يتم اكتشاف جلسة نشطة من المتصفح.');
                }
            } catch (sessionErr) {
                console.warn('[InternalServer] تحقق الجلسة عند البدء:', sessionErr.message);
            }

            // مزامنة قاعدة مشتركي وعدادات المعصرة تلقائياً في الخلفية لدمجها داخل المنظومة الموحدة
            try {
                const maasaraClient = require('./maasaraClient');
                const mCfg = maasaraClient.getMaasaraConfig();
                if (mCfg && mCfg.userId && mCfg.password) {
                    maasaraClient.ensureSession(false)
                        .then(() => {
                            const st = maasaraClient.startMaasaraCustomersSync(false);
                            console.log(`[InternalServer] Maasara customer cache: ${st.count} records (syncing: ${st.syncing}).`);
                        })
                        .catch((mErr) => console.warn('[InternalServer] Maasara background startup sync notice:', mErr.message));
                }
            } catch (_) {}

        }, 2000);
    });

    return server;
}

module.exports = { startInternalServer };

if (require.main === module) {
    startInternalServer(5002);
}
