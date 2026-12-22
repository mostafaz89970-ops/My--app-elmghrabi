const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const { execFile } = require('child_process');

const CACHE_DIR = path.join(__dirname, 'reports_cache');
if (!fs.existsSync(CACHE_DIR)) {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
}

const roundToTwo = (num) => Math.round((Number(num) || 0) * 100) / 100;

const FRESH_TTL_MS = 2 * 60 * 1000;
const QUICK_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const _sourceMemCache = { meedco: new Map(), maasara: new Map(), iskra: new Map() };
const _sourceInFlight = { meedco: new Map(), maasara: new Map(), iskra: new Map() };

function normalizeSyncOptions(options) {
    return typeof options === 'boolean' ? { forceSync: options } : (options || {});
}

async function withSourceSyncCache(bucket, cacheKey, cacheFile, options, liveFetcher) {
    const opts = normalizeSyncOptions(options);
    const memMap = _sourceMemCache[bucket];
    const flightMap = _sourceInFlight[bucket];

    if (!opts.forceSync) {
        const memEntry = memMap.get(cacheKey);
        if (memEntry) {
            const age = Date.now() - memEntry.ts;
            if (age <= FRESH_TTL_MS) {
                return { ...memEntry.data, isFreshCache: true };
            }
            if ((opts.preferCache || opts.cacheOnly) && age <= QUICK_CACHE_TTL_MS) {
                return { ...memEntry.data, isQuickCache: true };
            }
        }

        if (cacheFile && fs.existsSync(cacheFile)) {
            try {
                const diskData = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
                if (diskData && diskData.success && Array.isArray(diskData.users)) {
                    const fetchedMs = diskData.fetchedAt ? Date.parse(diskData.fetchedAt) : fs.statSync(cacheFile).mtimeMs;
                    const age = Date.now() - (isNaN(fetchedMs) ? 0 : fetchedMs);
                    memMap.set(cacheKey, { ts: fetchedMs || Date.now(), data: diskData });
                    if (age <= FRESH_TTL_MS) {
                        return { ...diskData, isFreshCache: true };
                    }
                    if ((opts.preferCache || opts.cacheOnly) && age <= QUICK_CACHE_TTL_MS) {
                        return { ...diskData, isQuickCache: true };
                    }
                }
            } catch (_) {}
        }

        if (opts.cacheOnly) {
            if (!flightMap.has(cacheKey)) {
                const bgPromise = (async () => {
                    try {
                        const res = await liveFetcher();
                        if (res && res.success && !res.isCached && !res.isQuickCache && res.connected !== false) {
                            memMap.set(cacheKey, { ts: Date.now(), data: res });
                        }
                        return res;
                    } catch (_) {
                        return null;
                    } finally {
                        flightMap.delete(cacheKey);
                    }
                })();
                flightMap.set(cacheKey, bgPromise);
            }
            return { success: true, connected: false, isPendingBackgroundWarm: true, users: [] };
        }

        if (flightMap.has(cacheKey)) {
            return flightMap.get(cacheKey);
        }
    }

    const workPromise = (async () => {
        try {
            const res = await liveFetcher();
            if (res && res.success && !res.isCached && !res.isQuickCache && res.connected !== false) {
                memMap.set(cacheKey, { ts: Date.now(), data: res });
            }
            return res;
        } finally {
            flightMap.delete(cacheKey);
        }
    })();

    flightMap.set(cacheKey, workPromise);
    return workPromise;
}

function getLocalYmd(date = new Date()) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

function shiftYmd(ymd, deltaDays) {
    const parts = String(ymd || '').slice(0, 10).split('-').map(Number);
    if (parts.length !== 3 || parts.some(isNaN)) return String(ymd || '').slice(0, 10);
    const utcMs = Date.UTC(parts[0], parts[1] - 1, parts[2]) + deltaDays * 86400000;
    return new Date(utcMs).toISOString().slice(0, 10);
}

function extractPaymentYmd(paymentTimeStr) {
    if (!paymentTimeStr) return null;
    const cleanTime = String(paymentTimeStr)
        .replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '')
        .replace(/[٠-٩]/g, ch => String('٠١٢٣٤٥٦٧٨٩'.indexOf(ch)))
        .trim();

    const ymdMatch = cleanTime.match(/(?:^|\D)(\d{4})[/\-](\d{1,2})[/\-](\d{1,2})(?:\D|$)/);
    if (ymdMatch) {
        const [, yyyy, m, d] = ymdMatch;
        return `${yyyy}-${String(parseInt(m, 10)).padStart(2, '0')}-${String(parseInt(d, 10)).padStart(2, '0')}`;
    }
    const dmyMatch = cleanTime.match(/(?:^|\D)(\d{1,2})[/\-](\d{1,2})[/\-](\d{4})(?:\D|$)/);
    if (dmyMatch) {
        const [, d, m, yyyy] = dmyMatch;
        return `${yyyy}-${String(parseInt(m, 10)).padStart(2, '0')}-${String(parseInt(d, 10)).padStart(2, '0')}`;
    }
    return null;
}

function matchesPaymentDateRange(paymentTimeStr, startYmd, endYmd) {
    const startClean = String(startYmd || '').trim().slice(0, 10);
    const endClean = String(endYmd || startClean).trim().slice(0, 10);
    const itemYmd = extractPaymentYmd(paymentTimeStr);
    if (itemYmd) {
        return itemYmd >= startClean && itemYmd <= endClean;
    }
    return startClean ? String(paymentTimeStr || '').includes(startClean) : false;
}

function matchesPaymentDate(paymentTimeStr, targetYmd) {
    return matchesPaymentDateRange(paymentTimeStr, targetYmd, targetYmd);
}

function buildMeedcoTotalSalesPayload(fromDate, toDate, { sectorIds = [], publicAdminIds = [], subAdminIds = [] } = {}) {
    return JSON.stringify({
        fromDate,
        toDate,
        CustomerTypeIds: null,
        ProvinceIds: null,
        sectorIds: (sectorIds || []).filter(Boolean),
        publicAdminIds: (publicAdminIds || []).filter(Boolean),
        subAdminIds: (subAdminIds || []).filter(Boolean),
        commercialSectorIds: null,
        purposesOfUseIds: null,
        regionIds: null,
        engineerCode: "",
        accountRefrence: "",
        SubscriptionTypesIds: null,
        activityIds: null,
        placeDescriptionIds: null,
        meterCompanyIds: null,
        meterIds: null,
        customerNumber: "",
        meterNumber: "",
        customerName: "",
        reChargeCenters: null,
        reportType: 1,
        paymentType: null,
        userId: null,
        sectorIdsOnCharge: null,
        publicAdminIdsOnCharge: null
    });
}

async function downloadMeedcoTotalSalesExcel(payloadJson, timeoutMs = 60000) {
    const unifiedClient = require('./unifiedCardClient');
    const fetchReport = (authToken) => new Promise((resolve, reject) => {
        const req = https.request({
            hostname: 'report-api-prod.meedco.cyuni.net',
            port: 443,
            path: '/ChargingReports/TotalSalesUserExcel',
            method: 'POST',
            headers: {
                'Authorization': 'Bearer ' + authToken,
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payloadJson),
                'Origin': 'https://report-prod.meedco.cyuni.net',
                'Referer': 'https://report-prod.meedco.cyuni.net/',
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
            },
            rejectUnauthorized: false
        }, (res) => {
            if (res.statusCode !== 200) {
                let errBody = '';
                res.on('data', d => errBody += d);
                res.on('end', () => {
                    const error = new Error(`MEEDCO HTTP ${res.statusCode}: ${errBody}`);
                    error.statusCode = res.statusCode;
                    reject(error);
                });
                return;
            }
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => resolve(Buffer.concat(chunks)));
        });
        req.on('error', reject);
        req.setTimeout(timeoutMs, () => {
            req.destroy();
            reject(new Error('انتهت مهلة الاتصال بسيرفر التقارير'));
        });
        req.write(payloadJson);
        req.end();
    });

    let token = await unifiedClient.getReportApiToken(false);
    try {
        return await fetchReport(token);
    } catch (err) {
        if (err.statusCode !== 401) throw err;
        console.warn('[ReportSync] MEEDCO Report API rejected the token; refreshing isolated report token.');
        token = await unifiedClient.getReportApiToken(true);
        return await fetchReport(token);
    }
}

/**
 * جلب أسماء المحصلين الفعليين من تقرير المبيعات لفرع محدد خلال آخر N يوم
 */
async function fetchActiveMeedcoCashiersForScope({ sectorIds = [], publicAdminIds = [], subAdminIds = [], daysBack = 14 } = {}) {
    const sIds = (sectorIds || []).filter(Boolean);
    const pIds = (publicAdminIds || []).filter(Boolean);
    const bIds = (subAdminIds || []).filter(Boolean);
    if (sIds.length === 0 && pIds.length === 0 && bIds.length === 0) return [];

    const endStr = getLocalYmd();
    const startStr = shiftYmd(endStr, -Math.max(1, Number(daysBack) || 14));
    const fromDate = `${shiftYmd(startStr, -1)}T21:00:00.000Z`;
    const toDate = `${endStr}T23:59:59.999Z`;
    const payload = buildMeedcoTotalSalesPayload(fromDate, toDate, {
        sectorIds: sIds,
        publicAdminIds: pIds,
        subAdminIds: bIds
    });

    const excelBuffer = await downloadMeedcoTotalSalesExcel(payload, 45000);
    const tempExcelPath = path.join(CACHE_DIR, `temp_cashiers_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.xlsx`);
    fs.writeFileSync(tempExcelPath, excelBuffer);

    const scriptPath = path.join(__dirname, 'parse_meedco_excel.py');
    const parsed = await new Promise((resolve, reject) => {
        execFile('python', [scriptPath, '--cashiers-only', tempExcelPath], { maxBuffer: 1024 * 1024 * 20, encoding: 'utf8' }, (err, stdout, stderr) => {
            try { fs.unlinkSync(tempExcelPath); } catch (_) {}
            if (err) return reject(new Error('Python cashiers parse error: ' + (stderr || err.message)));
            try {
                resolve(JSON.parse(stdout));
            } catch (e) {
                reject(new Error('Failed to parse cashiers JSON output: ' + e.message));
            }
        });
    });

    return (parsed && parsed.success && Array.isArray(parsed.cashiers)) ? parsed.cashiers : [];
}

/**
 * جلب تقرير مبيعات وشحنات المنظومة الموحدة لليوم المحدد
 */
async function fetchMeedcoDailySales(dateStr, toDateStr = null, options = {}) {
    if (!dateStr) {
        dateStr = getLocalYmd();
    }
    const startStr = String(dateStr).trim().slice(0, 10);
    const endStr = toDateStr ? String(toDateStr).trim().slice(0, 10) : startStr;
    const cacheKey = startStr === endStr ? startStr : `${startStr}_${endStr}`;
    const cacheFile = path.join(CACHE_DIR, `meedco_${cacheKey}.json`);
    const unifiedClient = require('./unifiedCardClient');

    return withSourceSyncCache('meedco', cacheKey, cacheFile, options, async () => {
    try {
        const cfg = unifiedClient.getMeedcoConfig() || {};
        const pubId = cfg.publicAdministrationId ?? cfg.publicAdminId ?? null;
        const subId = cfg.subAdministrationId ?? cfg.subAdminId ?? null;

        const prevDateStr = shiftYmd(startStr, -1);
        const fromDate = `${prevDateStr}T21:00:00.000Z`;
        const toDate = `${endStr}T23:59:59.999Z`;

        const buildPayload = (fDate, tDate) => buildMeedcoTotalSalesPayload(fDate, tDate, {
            sectorIds: cfg.sectorId ? [cfg.sectorId] : [],
            publicAdminIds: pubId ? [pubId] : [],
            subAdminIds: subId ? [subId] : []
        });

        const initialPayload = buildPayload(fromDate, toDate);
        const excelBuffer = await downloadMeedcoTotalSalesExcel(initialPayload, 60000);

        const tempExcelPath = path.join(CACHE_DIR, `temp_meedco_${cacheKey}_${Date.now()}.xlsx`);
        fs.writeFileSync(tempExcelPath, excelBuffer);

        // تشغيل بارسر البايثون المعتمد
        const scriptPath = path.join(__dirname, 'parse_meedco_excel.py');
        let parsedResult = await new Promise((resolve, reject) => {
            execFile('python', [scriptPath, tempExcelPath], { maxBuffer: 1024 * 1024 * 50, encoding: 'utf8' }, (err, stdout, stderr) => {
                try { fs.unlinkSync(tempExcelPath); } catch (e) {}
                if (err) {
                    return reject(new Error('Python parse error: ' + (stderr || err.message)));
                }
                try {
                    const parsed = JSON.parse(stdout);
                    resolve(parsed);
                } catch (e) {
                    reject(new Error('Failed to parse python JSON output: ' + e.message));
                }
            });
        });

        // عزل شحنات النطاق الزمني المطلوب بدقة حسب وقت السداد المحلي (لمنع فقدان عمليات 00:00-03:00 ص أو تداخل أيام مجاورة)
        if (parsedResult && parsedResult.success && Array.isArray(parsedResult.users)) {
            const filteredUsers = parsedResult.users.map(u => {
                const rawItems = Array.isArray(u.items) ? u.items : [];
                if (rawItems.length === 0) return u;
                const scopedItems = rawItems.filter(it => {
                    const payRaw = it.paymentTime || it.paymentDate;
                    return !extractPaymentYmd(payRaw) || matchesPaymentDateRange(payRaw, startStr, endStr);
                });
                if (scopedItems.length === 0) return null;
                const sumAmount = roundToTwo(scopedItems.reduce((acc, it) => acc + (Number(it.amount) || 0), 0));
                return {
                    ...u,
                    totalAmount: sumAmount,
                    rechargesCount: scopedItems.length,
                    items: scopedItems
                };
            }).filter(Boolean);

            parsedResult = {
                ...parsedResult,
                users: filteredUsers,
                totalUsers: filteredUsers.length,
                totalRecharges: filteredUsers.reduce((s, u) => s + (u.rechargesCount || 0), 0),
                totalRevenue: roundToTwo(filteredUsers.reduce((s, u) => s + (u.totalAmount || 0), 0))
            };
        }

        // خطة بديلة إذا عادت النتيجة فارغة لليوم الواحد: تجربة نافذة أوسع بيوم كامل
        if (startStr === endStr && (!parsedResult || !parsedResult.users || parsedResult.users.length === 0)) {
            try {
                const widerFromDate = `${prevDateStr}T00:00:00.000Z`;
                const widerPayload = buildPayload(widerFromDate, toDate);
                const widerBuffer = await downloadMeedcoTotalSalesExcel(widerPayload, 45000);
                const widerTempPath = path.join(CACHE_DIR, `temp_meedco_wider_${cacheKey}_${Date.now()}.xlsx`);
                fs.writeFileSync(widerTempPath, widerBuffer);
                const widerParsed = await new Promise((resolve) => {
                    execFile('python', [scriptPath, widerTempPath], { maxBuffer: 1024 * 1024 * 50, encoding: 'utf8' }, (err, stdout) => {
                        try { fs.unlinkSync(widerTempPath); } catch (e) {}
                        if (err) return resolve(null);
                        try { resolve(JSON.parse(stdout)); } catch (e) { resolve(null); }
                    });
                });
                if (widerParsed && widerParsed.success && Array.isArray(widerParsed.users) && widerParsed.users.length > 0) {
                    // عزل شحنات اليوم فقط وحساب إجماليات اليوم فقط
                    const todayUsers = widerParsed.users.map(u => {
                        const targetItems = (u.items || []).filter(it => matchesPaymentDate(it.paymentTime || it.paymentDate, startStr));
                        if (targetItems.length > 0) {
                            const sumAmount = roundToTwo(targetItems.reduce((acc, it) => acc + (Number(it.amount) || 0), 0));
                            return {
                                ...u,
                                totalAmount: sumAmount,
                                rechargesCount: targetItems.length,
                                items: targetItems,
                                isExtractedFromShift: true
                            };
                        }
                        return null;
                    }).filter(Boolean);
                    if (todayUsers.length > 0) {
                        parsedResult = {
                            ...widerParsed,
                            users: todayUsers,
                            isFallbackExtracted: true
                        };
                    }
                }
            } catch (fbErr) {
                console.warn('[ReportSync] MEEDCO shift fallback failed:', fbErr.message);
            }
        }

        if (parsedResult && parsedResult.success) {
            parsedResult.fetchedAt = new Date().toISOString();
            fs.writeFileSync(cacheFile, JSON.stringify(parsedResult, null, 2), 'utf8');
            return parsedResult;
        } else {
            throw new Error((parsedResult && parsedResult.error) || 'Failed to extract MEEDCO report data');
        }

    } catch (err) {
        console.warn(`[ReportSync] MEEDCO live fetch failed for ${cacheKey}:`, err.message);
        // Fallback to cache if exists
        const endDayCache = path.join(CACHE_DIR, `meedco_${endStr}.json`);
        const fallbackFiles = startStr === endStr ? [cacheFile] : [cacheFile, endDayCache];
        for (const f of fallbackFiles) {
            if (fs.existsSync(f)) {
                try {
                    const cached = JSON.parse(fs.readFileSync(f, 'utf8'));
                    cached.isCached = true;
                    return cached;
                } catch (e) {}
            }
        }
        return { success: false, error: err.message, users: [] };
    }
    });
}

function normalizeArabic(str) {
    if (!str) return '';
    return str
        .replace(/^(محاسب|المهندس|مهندس|أستاذ|استاذ|ا|م)\s*\/\s*/g, '')
        .replace(/[أإآ]/g, 'ا')
        .replace(/ة/g, 'ه')
        .replace(/ى/g, 'ي')
        .replace(/\s+/g, ' ')
        .trim();
}

function isArabicMatch(name1, name2) {
    if (!name1 || !name2) return false;
    const n1 = normalizeArabic(name1);
    const n2 = normalizeArabic(name2);
    if (n1 === n2) return true;

    // Compact comparison (stripping spaces for "عبد الستار" vs "عبدالستار")
    const c1 = n1.replace(/\s+/g, '');
    const c2 = n2.replace(/\s+/g, '');
    if (c1 === c2) return true;
    if (c1.startsWith(c2) || c2.startsWith(c1)) return true;

    const words1 = n1.split(' ').filter(w => w.length > 1);
    const words2 = n2.split(' ').filter(w => w.length > 1);

    // If first names exist, they MUST match (prevent matching completely different individuals)
    if (words1.length > 0 && words2.length > 0) {
        const w1_first = words1[0];
        const w2_first = words2[0];
        if (w1_first !== w2_first && !w1_first.includes(w2_first) && !w2_first.includes(w1_first)) {
            return false;
        }
    }

    const matchCount = words1.filter(w1 => words2.some(w2 => w1 === w2 || (w1.length > 3 && (w1.includes(w2) || w2.includes(w1))))).length;
    return matchCount >= 2;
}

const maasaraFileParsedCache = new Map();

/**
 * جلب تقرير معصرة (Maasara) لليوم المحدد
 */
async function fetchMaasaraDailySales(dateStr, toDateStr = null, options = {}) {
    if (!dateStr) {
        dateStr = getLocalYmd();
    }
    const cleanDate = String(dateStr).trim().slice(0, 10);
    const cleanToDate = toDateStr ? String(toDateStr).trim().slice(0, 10) : cleanDate;
    const cacheKey = cleanDate === cleanToDate ? cleanDate : `${cleanDate}_${cleanToDate}`;
    const cacheFile = path.join(CACHE_DIR, `maasara_${cacheKey}.json`);

    return withSourceSyncCache('maasara', cacheKey, cacheFile, options, async () => {
    // 1. جلب آلي ومباشر من سيرفر المعصرة عبر maasaraClient لليوم المحدد فقط
    try {
        const maasaraClient = require('./maasaraClient');
        const liveReport = await maasaraClient.fetchDailyReport(cleanDate, cleanToDate);
        if (liveReport && liveReport.success && Array.isArray(liveReport.users) && liveReport.users.length > 0) {
            return liveReport;
        }
    } catch (liveErr) {
        console.warn(`[ReportSync] Maasara direct client error:`, liveErr.message);
    }

    const liveCacheFile = path.join(CACHE_DIR, `maasara_live_${dateStr}.json`);
    if (fs.existsSync(liveCacheFile)) {
        try {
            const liveRaw = JSON.parse(fs.readFileSync(liveCacheFile, 'utf8'));
            if (liveRaw && Array.isArray(liveRaw.users) && liveRaw.users.length > 0) {
                liveRaw.isCached = true;
                // Normalize: live cache uses amount/count, standard expects totalAmount/rechargesCount
                liveRaw.users = liveRaw.users.map(u => ({
                    ...u,
                    userName: u.userName || u.name || '',
                    totalAmount: Number(u.totalAmount || u.amount || 0),
                    rechargesCount: Number(u.rechargesCount || u.count || 0),
                    items: (u.items || []).map(it => ({
                        ...it,
                        paymentDate: it.paymentDate || (liveRaw.targetDate || dateStr),
                        amount: Number(it.amount || 0)
                    }))
                }));
                return liveRaw;
            }
        } catch (e) {}
    }

    try {
        // 1. البحث عن كافة شيتات معصرة في مجلد التنزيلات أو الكاش
        const downloadsDir = path.join(process.env.USERPROFILE || 'C:\\Users\\AL-Motahida', 'Downloads');
        const candidateFiles = [];

        if (fs.existsSync(downloadsDir)) {
            const files = fs.readdirSync(downloadsDir);
            for (const f of files) {
                if (f.toLowerCase().endsWith('.xlsx')) {
                    if (f.includes('مبيعات المستخدم') || f.includes('معصرة') || f.includes('maasara')) {
                        const full = path.join(downloadsDir, f);
                        try {
                            candidateFiles.push({ path: full, mtime: fs.statSync(full).mtimeMs, name: f });
                        } catch (e) {}
                    }
                }
            }
        }

        const directCacheExcel = path.join(CACHE_DIR, `maasara_${dateStr}.xlsx`);
        if (fs.existsSync(directCacheExcel)) {
            candidateFiles.unshift({ path: directCacheExcel, mtime: Date.now(), name: `maasara_${dateStr}.xlsx` });
        }

        if (candidateFiles.length > 0) {
            candidateFiles.sort((a, b) => b.mtime - a.mtime);
            const scriptPath = path.join(__dirname, 'parse_maasara_excel.py');
            const usersMap = new Map();
            let totalAmount = 0;
            let totalRecharges = 0;

            for (const cFile of candidateFiles) {
                const cacheKey = `${cFile.path}_${cFile.mtime}`;
                let fullParsed = maasaraFileParsedCache.get(cacheKey);
                if (!fullParsed) {
                    fullParsed = await new Promise((resolve) => {
                        execFile('python', [scriptPath, cFile.path, 'all'], { maxBuffer: 1024 * 1024 * 30, encoding: 'utf8' }, (err, stdout) => {
                            if (err) return resolve(null);
                            try { resolve(JSON.parse(stdout)); } catch (e) { resolve(null); }
                        });
                    });
                    if (fullParsed && fullParsed.success) {
                        maasaraFileParsedCache.set(cacheKey, fullParsed);
                    }
                }

                if (fullParsed && fullParsed.success && Array.isArray(fullParsed.users)) {
                    for (const u of fullParsed.users) {
                        const normKey = normalizeArabic(u.userName);

                        let uItems = u.items || [];
                        let uCount = u.rechargesCount || 0;
                        let uAmt = u.totalAmount || 0;

                        if (dateStr && dateStr.toLowerCase() !== 'all') {
                            uItems = (u.items || []).filter(it => it.paymentDate === dateStr);
                            uCount = uItems.length;
                            uAmt = Math.round(uItems.reduce((acc, it) => acc + (it.amount || 0), 0) * 100) / 100;
                        }

                        const uCopy = {
                            ...u,
                            date: dateStr,
                            rechargesCount: uCount,
                            totalAmount: uAmt,
                            items: uItems,
                            dailyBreakdown: u.dailyBreakdown || []
                        };

                        if (!usersMap.has(normKey)) {
                            usersMap.set(normKey, uCopy);
                        } else {
                            const exist = usersMap.get(normKey);
                            if ((!exist.rechargesCount || exist.rechargesCount === 0) && uCopy.rechargesCount > 0) {
                                usersMap.set(normKey, { ...exist, ...uCopy });
                            }
                        }
                    }
                }
            }

            const usersList = Array.from(usersMap.values());
            if (usersList.length > 0) {
                totalAmount = usersList.reduce((sum, u) => sum + (u.totalAmount || 0), 0);
                totalRecharges = usersList.reduce((sum, u) => sum + (u.rechargesCount || 0), 0);
                const finalResult = {
                    success: true,
                    connected: true,
                    totalUsers: usersList.length,
                    totalRecharges: totalRecharges,
                    totalAmount: Math.round(totalAmount * 100) / 100,
                    users: usersList,
                    fetchedAt: new Date().toISOString()
                };
                fs.writeFileSync(cacheFile, JSON.stringify(finalResult, null, 2), 'utf8');
                return finalResult;
            } else {
                return {
                    success: true,
                    connected: true,
                    totalUsers: 0,
                    totalRecharges: 0,
                    totalAmount: 0,
                    users: [],
                    fetchedAt: new Date().toISOString()
                };
            }
        }
    } catch (e) {
        console.warn(`[ReportSync] Maasara parse warning:`, e.message);
    }

    if (fs.existsSync(cacheFile)) {
        try {
            const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
            cached.isCached = true;
            return cached;
        } catch (e) {}
    }
    return { success: true, connected: false, totalUsers: 0, totalRecharges: 0, totalAmount: 0, users: [] };
    });
}

/**
 * جلب تقرير إسكرا (Iskra) لليوم المحدد - اتصال حي وقراءة رسمية
 */
async function fetchIskraDailySales(dateStr, toDateStr = null, options = {}) {
    if (!dateStr) {
        dateStr = getLocalYmd();
    }
    const startStr = String(dateStr).trim().slice(0, 10);
    const endStr = toDateStr ? String(toDateStr).trim().slice(0, 10) : startStr;
    const cacheKey = startStr === endStr ? startStr : `${startStr}_${endStr}`;
    const cacheFile = path.join(CACHE_DIR, `iskra_${cacheKey}.json`);

    return withSourceSyncCache('iskra', cacheKey, cacheFile, options, async () => {
    try {
        // 1. تسجيل الدخول إلى منظومة إسكرا
        const loginPayload = JSON.stringify({
            userName: 'اشرف فتحى عبدالوهاب',
            password: '123456',
            stationId: 32,
            ignoreIP: 'true'
        });

        const loginRes = await new Promise((resolve, reject) => {
            const req = http.request({
                hostname: '200.1.1.201',
                port: 8013,
                path: '/SPMeters/user/login',
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json;charset=UTF-8',
                    'Content-Length': Buffer.byteLength(loginPayload)
                },
                timeout: 4000
            }, (res) => {
                let body = '';
                res.on('data', d => body += d);
                res.on('end', () => {
                    if (res.statusCode === 200) {
                        const cookieHeader = res.headers['set-cookie'];
                        let sessionId = '';
                        if (cookieHeader) {
                            const match = cookieHeader.find(c => c.includes('JSESSIONID='));
                            if (match) {
                                sessionId = match.split(';')[0].trim();
                            }
                        }
                        try {
                            const userArr = JSON.parse(body);
                            const userId = userArr[0]?.userId || 3841;
                            resolve({ sessionId, userId });
                        } catch (e) {
                            resolve({ sessionId, userId: 3841 });
                        }
                    } else {
                        reject(new Error(`Iskra login failed HTTP ${res.statusCode}`));
                    }
                });
            });
            req.on('error', reject);
            req.on('timeout', () => { req.destroy(); reject(new Error('Iskra connection timeout')); });
            req.write(loginPayload);
            req.end();
        });

        const { sessionId, userId } = loginRes;

        const executeIskraReport = async (repId) => {
            const reportPayload = JSON.stringify({
                reportId: repId,
                extention: 'XLSX',
                filters: [
                    { name: 'FROM_DATE', jasperKey: 'FROM_DATE', value: startStr },
                    { name: 'TO_DATE', jasperKey: 'TO_DATE', value: endStr },
                    { name: 'STATION_IDS', jasperKey: 'STATION_IDS', value: '32' },
                    { name: 'SECTOR_IDS', jasperKey: 'SECTOR_IDS', value: '5' }
                ]
            });

            const xlsxBuffer = await new Promise((resolve, reject) => {
                const req = http.request({
                    hostname: '200.1.1.201',
                    port: 8013,
                    path: '/SPMeters/api/report/execute',
                    method: 'POST',
                    headers: {
                        'Cookie': sessionId,
                        'userId': String(userId),
                        'stationIds': '32',
                        'stationIdsReports': '32',
                        'Content-Type': 'application/json;charset=UTF-8',
                        'Content-Length': Buffer.byteLength(reportPayload)
                    },
                    timeout: 10000
                }, (res) => {
                    if (res.statusCode !== 200) {
                        let errBody = '';
                        res.on('data', d => errBody += d);
                        res.on('end', () => reject(new Error(`Iskra report HTTP ${res.statusCode}: ${errBody}`)));
                        return;
                    }
                    const chunks = [];
                    res.on('data', c => chunks.push(c));
                    res.on('end', () => resolve(Buffer.concat(chunks)));
                });
                req.on('error', reject);
                req.on('timeout', () => { req.destroy(); reject(new Error('Iskra execute report timeout')); });
                req.write(reportPayload);
                req.end();
            });

            const tempXlsxPath = path.join(CACHE_DIR, `temp_iskra_${repId}_${dateStr}_${Date.now()}.xlsx`);
            fs.writeFileSync(tempXlsxPath, xlsxBuffer);

            const scriptPath = path.join(__dirname, 'parse_iskra_excel.py');
            return new Promise((resolve, reject) => {
                execFile('python', [scriptPath, tempXlsxPath], { maxBuffer: 1024 * 1024 * 50, encoding: 'utf8' }, (err, stdout, stderr) => {
                    try { fs.unlinkSync(tempXlsxPath); } catch (e) {}
                    if (err) return reject(new Error('Python parse error: ' + (stderr || err.message)));
                    try {
                        resolve(JSON.parse(stdout));
                    } catch (e) {
                        reject(new Error('Failed to parse Iskra JSON: ' + e.message));
                    }
                });
            });
        };

        // 2. تشغيل تقرير الشحنات التفصيلي (Report 15) أولاً؛ وتشغيل (Report 14) فقط عند فشل Report 15
        let parsedResult = await executeIskraReport(15).catch(() => null);
        if (!parsedResult || !parsedResult.success) {
            parsedResult = await executeIskraReport(14).catch(() => null);
        }

        if (parsedResult && parsedResult.success) {
            parsedResult.fetchedAt = new Date().toISOString();
            fs.writeFileSync(cacheFile, JSON.stringify(parsedResult, null, 2), 'utf8');
            return parsedResult;
        } else {
            throw new Error((parsedResult && parsedResult.error) || 'Failed to extract Iskra data');
        }

    } catch (err) {
        console.warn(`[ReportSync] Iskra fetch failed for ${dateStr}:`, err.message);
        if (fs.existsSync(cacheFile)) {
            try {
                const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
                cached.isCached = true;
                return cached;
            } catch (e) {}
        }
        return { success: false, error: err.message, users: [] };
    }
    });
}

/**
 * جلب الأرقام المحددة لمستخدم معين في يوم محدد لجميع البرامج مع دعم النطاق الزمني وفلترة اليوم فقط
 */
async function getUserDailyPrograms(dateStr, targetUserName, toDateStr = null, todayOnly = false, options = {}) {
    if (!targetUserName) return null;
    const opts = normalizeSyncOptions(options);
    const cleanTarget = targetUserName.replace(/\s+/g, ' ').trim();
    const cleanDate = (dateStr || getLocalYmd()).trim();
    const cleanToDate = toDateStr ? toDateStr.trim() : cleanDate;
    const targetDay = (todayOnly && cleanDate !== cleanToDate)
        ? (cleanToDate > cleanDate ? cleanToDate : cleanDate)
        : cleanDate;
    const maasaraFrom = (todayOnly || cleanDate === cleanToDate) ? targetDay : cleanDate;
    const maasaraTo = (todayOnly || cleanDate === cleanToDate) ? targetDay : cleanToDate;

    // جلب بيانات البرامج الثلاثة بالتوازي لتقليل وقت الانتظار لأدنى حد ممكن
    const [meedcoData, maasaraData, iskraData] = await Promise.all([
        fetchMeedcoDailySales(cleanDate, cleanToDate, opts),
        fetchMaasaraDailySales(maasaraFrom, maasaraTo, opts),
        fetchIskraDailySales(maasaraFrom, maasaraTo, opts)
    ]);

    // 1. MEEDCO
    let meedcoAmount = 0;
    let meedcoCount = 0;
    let meedcoItems = [];
    let meedcoFullRangeAmount = 0;
    let meedcoFullRangeCount = 0;

    if (meedcoData && meedcoData.success && Array.isArray(meedcoData.users)) {
        const matchedUsers = meedcoData.users.filter(u => isArabicMatch(u.userName, cleanTarget));
        if (matchedUsers.length > 0) {
            const allItems = matchedUsers.flatMap(u => Array.isArray(u.items) ? u.items : []);
            meedcoFullRangeAmount = roundToTwo(matchedUsers.reduce((s, u) => s + (Number(u.totalAmount) || 0), 0));
            meedcoFullRangeCount = matchedUsers.reduce((s, u) => s + (Number(u.rechargesCount) || (u.items ? u.items.length : 0)), 0);

            if (todayOnly && cleanDate !== cleanToDate) {
                const todayItems = allItems.filter(it => matchesPaymentDate(it.paymentTime || it.paymentDate, targetDay));
                meedcoAmount = roundToTwo(todayItems.reduce((acc, it) => acc + (Number(it.amount) || 0), 0));
                meedcoCount = todayItems.length;
                meedcoItems = todayItems;
            } else {
                meedcoAmount = meedcoFullRangeAmount;
                meedcoCount = meedcoFullRangeCount;
                meedcoItems = allItems;
            }
        }
    }

    // 2. معصرة - جلب النطاق أو اليوم المحدد مباشرة
    let maasaraAmount = 0;
    let maasaraCount = 0;
    let maasaraItems = [];
    let maasaraDailyBreakdown = [];
    if (maasaraData && Array.isArray(maasaraData.users)) {
        const matchedUsers = maasaraData.users.filter(u => isArabicMatch(u.userName, cleanTarget));
        if (matchedUsers.length > 0) {
            maasaraAmount = roundToTwo(matchedUsers.reduce((s, u) => s + Number(u.totalAmount || u.amount || 0), 0));
            maasaraCount = matchedUsers.reduce((s, u) => s + Number(u.rechargesCount || u.count || 0), 0);
            maasaraItems = matchedUsers.flatMap(u => Array.isArray(u.items) ? u.items : []);
            maasaraDailyBreakdown = matchedUsers.flatMap(u => Array.isArray(u.dailyBreakdown) ? u.dailyBreakdown : []);
        }
    }
    // إذا لم توجد بيانات، نفحص كل ملفات الكاش الحية في reports_cache
    if (maasaraAmount === 0) {
        try {
            const liveFiles = fs.readdirSync(CACHE_DIR).filter(f => f.startsWith('maasara_live_') && f.endsWith('.json'));
            for (const lf of liveFiles) {
                const datePart = lf.replace('maasara_live_', '').replace('.json', '');
                if (datePart < maasaraFrom || datePart > maasaraTo) continue;
                const liveObj = JSON.parse(fs.readFileSync(path.join(CACHE_DIR, lf), 'utf8'));
                if (liveObj && Array.isArray(liveObj.users)) {
                    const matched = liveObj.users.filter(u => isArabicMatch(u.userName || u.name || '', cleanTarget));
                    if (matched.length > 0) {
                        maasaraAmount = roundToTwo(maasaraAmount + matched.reduce((s, u) => s + Number(u.totalAmount || u.amount || 0), 0));
                        maasaraCount += matched.reduce((s, u) => s + Number(u.rechargesCount || u.count || 0), 0);
                        maasaraItems.push(...matched.flatMap(u => (u.items || []).map(it => ({ ...it, paymentDate: it.paymentDate || datePart, amount: Number(it.amount || 0) }))));
                    }
                }
            }
        } catch (e) {}
    }

    // 3. إسكرا
    let iskraAmount = 0;
    let iskraCount = 0;
    let iskraItems = [];
    if (iskraData && Array.isArray(iskraData.users)) {
        const matchedUsers = iskraData.users.filter(u => isArabicMatch(u.userName, cleanTarget));
        if (matchedUsers.length > 0) {
            iskraAmount = roundToTwo(matchedUsers.reduce((s, u) => s + Number(u.totalAmount || 0), 0));
            iskraCount = matchedUsers.reduce((s, u) => s + Number(u.rechargesCount || (u.items ? u.items.length : 0)), 0);
            iskraItems = matchedUsers.flatMap(u => Array.isArray(u.items) ? u.items : []);
        }
    }

    const sourceWarnings = [
        { source: 'MEEDCO', data: meedcoData },
        { source: 'المعصرة', data: maasaraData },
        { source: 'إسكرا', data: iskraData }
    ].flatMap(({ source, data }) => {
        if (data && data.isPendingBackgroundWarm) return [];
        if (!data || data.success === false || data.connected === false) {
            return [{ source, date: targetDay, message: data?.error || 'تعذر الاتصال المباشر بالمنظومة' }];
        }
        return data.isCached
            ? [{ source, date: targetDay, message: 'تم استخدام بيانات محفوظة؛ لم يكتمل التحديث المباشر' }]
            : [];
    });

    const isPendingBackgroundWarm = Boolean(
        meedcoData?.isPendingBackgroundWarm || maasaraData?.isPendingBackgroundWarm || iskraData?.isPendingBackgroundWarm
    );

    return {
        date: targetDay,
        userName: targetUserName,
        isQuickCache: Boolean(meedcoData?.isQuickCache || maasaraData?.isQuickCache || iskraData?.isQuickCache),
        isPendingBackgroundWarm,
        unified: { amount: meedcoAmount, count: meedcoCount, itemsCount: meedcoItems.length, items: meedcoItems },
        maasara: { amount: maasaraAmount, count: maasaraCount, items: maasaraItems, dailyBreakdown: maasaraDailyBreakdown },
        iskra: { amount: iskraAmount, count: iskraCount, items: iskraItems },
        totalAmount: Math.round((meedcoAmount + maasaraAmount + iskraAmount) * 100) / 100,
        totalCount: meedcoCount + maasaraCount + iskraCount,
        meedcoItems: meedcoItems,
        maasaraItems: maasaraItems,
        iskraItems: iskraItems,
        sourceWarnings
    };
}

/**
 * جلب التقرير الشامل من الـ cache المحلي فقط (بدون اتصال بالسيرفر)
 */
function getComprehensiveReportFromCache(fromDateStr, toDateStr, branchFilter) {
    try {
        const cacheKey = `comprehensive_${fromDateStr}_${toDateStr}_${branchFilter || 'all'}`;
        const cacheFile = path.join(CACHE_DIR, `${cacheKey}.json`);
        if (fs.existsSync(cacheFile)) {
            const raw = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
            if (raw && raw.users) {
                raw.fromCache = true;
                return raw;
            }
        }
    } catch (e) {}
    return null;
}

/**
 * جلب حالة التصفية والتوريد الفعلية مباشرة من التطبيق الأساسي (MEEDCO)
 * طبقاً لهيكل الربط الرسمي في التطبيق الأساسي:
 * 1) POST /SupplyStorage/GetPaged بصيغة ITableState (sorting + paginator + filter.DateLastPaidFrom/To)
 * 2) POST /SupplyStorage/GetLastPaiedAmount لكل محصل باستخدام rechargeCenterId و publicAdministrationId الصحيحين
 *    مع حساب صافي تصفية اليوم عند وجود أرصدة أيام سابقة
 * 3) GET /SupplyStorage/IsUserPaidSupplyStorage للتحقق من حالة تصفية المستخدم الحالي
 */
async function fetchMeedcoLiveSettlementsForRange(fromDateStr, toDateStr, userList = []) {
    const out = {
        verifiedAny: false,
        userPaidSupplyFlag: null,
        getPagedRows: [],
        getPagedByUser: new Map(), // normalized key / userId -> { amount, count, portfolioNumbers: Set, userIds: Set }
        lastPaidRemainingByUser: new Map(), // userName -> { remD, remPrev }
        meedcoUserIdByName: new Map()
    };
    try {
        const unifiedClient = require('./unifiedCardClient');
        if (!unifiedClient || typeof unifiedClient.apiMeedcoRequest !== 'function') return out;
        if (typeof unifiedClient.ensureValidSession === 'function') {
            await Promise.race([unifiedClient.ensureValidSession(), new Promise(r => setTimeout(r, 2500))]);
        }
        const cfg = typeof unifiedClient.getMeedcoConfig === 'function' ? (unifiedClient.getMeedcoConfig() || {}) : {};
        const pubId = cfg.publicAdministrationId ?? cfg.publicAdminId ?? null;
        const defaultRechargeCenterId = cfg.rechargeCenterId ?? null;

        // 0. فحص حالة التصفية الفورية للمستخدم الحالي في MEEDCO
        const isPaidRes = await unifiedClient.apiMeedcoRequest('/SupplyStorage/IsUserPaidSupplyStorage', 'GET', null, false, 3000).catch(() => null);
        if (Number(isPaidRes?.status || 0) >= 200 && Number(isPaidRes?.status || 0) < 300 && isPaidRes?.data !== undefined) {
            out.verifiedAny = true;
            out.userPaidSupplyFlag = Boolean(isPaidRes.data === true || isPaidRes.data === 1 || isPaidRes.data === '1');
        }

        // 1. جلب سجل توريدات الخزينة المركزية الفعلي من MEEDCO (/SupplyStorage/GetPaged) بصيغة ITableState الرسمية
        const buildTablePayload = (withDateRange) => ({
            filter: withDateRange
                ? {
                    userId: null,
                    rechargeCenterId: null,
                    DateLastPaidFrom: fromDateStr,
                    DateLastPaidTo: toDateStr
                }
                : { userId: null, rechargeCenterId: null, DateLastPaidFrom: null, DateLastPaidTo: null },
            paginator: { page: 1, pageSize: 200, total: 0, pageSizes: [] },
            sorting: { column: 'dateLastPaid', direction: 'desc' },
            searchTerm: ''
        });

        let pagedRes = await unifiedClient.apiMeedcoRequest('/SupplyStorage/GetPaged', 'POST', buildTablePayload(true), false, 4500).catch(() => null);
        const extractPagedList = (res) => {
            if (!res) return [];
            if (Array.isArray(res.data?.result)) return res.data.result;
            if (Array.isArray(res.data)) return res.data;
            if (Array.isArray(res.result?.data)) return res.result.data;
            if (Array.isArray(res.data?.items)) return res.data.items;
            return [];
        };
        let rawList = extractPagedList(pagedRes);

        // fallback بدون فلتر تاريخ إذا كانت صيغة السيرفر تقبل التاريخ بدون فلتر ثم نفلتر محلياً
        if (Number(pagedRes?.status || 0) >= 200 && Number(pagedRes?.status || 0) < 300 && rawList.length === 0) {
            const unfilteredRes = await unifiedClient.apiMeedcoRequest('/SupplyStorage/GetPaged', 'POST', buildTablePayload(false), false, 4500).catch(() => null);
            const unfilteredList = extractPagedList(unfilteredRes);
            if (unfilteredList.length > 0) {
                pagedRes = unfilteredRes;
                rawList = unfilteredList;
            }
        }

        if (Number(pagedRes?.status || 0) >= 200 && Number(pagedRes?.status || 0) < 300) {
            out.verifiedAny = true;
            for (const r of rawList) {
                if (!r) continue;
                const dRaw = String(r.dateLastPaid || r.date || r.createdAt || '').trim();
                const dYmd = extractPaymentYmd(dRaw) || dRaw.slice(0, 10);
                if (!dYmd || dYmd < fromDateStr || dYmd > toDateStr) continue;
                const uName = String(r.userName || r.collectorName || '').replace(/\s+/g, ' ').trim();
                const uId = r.userId ? String(r.userId).trim() : '';
                const amt = Number(r.totalAmount ?? r.paidAmount ?? 0) || 0;
                if ((!uName && !uId) || amt <= 0) continue;
                out.getPagedRows.push({ ...r, _ymd: dYmd, userName: uName || uId, userId: uId, totalAmount: amt });

                let bucket = null;
                for (const [k, v] of out.getPagedByUser.entries()) {
                    if ((uId && v.userIds.has(uId)) || (uName && isArabicMatch(k, uName))) {
                        bucket = v;
                        break;
                    }
                }
                if (!bucket) {
                    bucket = { amount: 0, count: 0, portfolioNumbers: new Set(), userIds: new Set() };
                    out.getPagedByUser.set(uName || uId, bucket);
                }
                if (uId) bucket.userIds.add(uId);
                bucket.amount = roundToTwo(bucket.amount + amt);
                bucket.count += 1;
                if (r.portfolioNumber) bucket.portfolioNumbers.add(String(r.portfolioNumber).trim());
                if (r.recieptNumber || r.receiptNumber) bucket.portfolioNumbers.add(String(r.recieptNumber || r.receiptNumber).trim());
            }
        }

        // 2. لليوم الواحد: التحقق المباشر لكل محصل له مبيعات MEEDCO عبر /SupplyStorage/GetLastPaiedAmount
        const candidates = (userList || []).filter(u => Number(u?.meedco?.amount || 0) > 0);
        if (fromDateStr === toDateStr && candidates.length > 0) {
            let usersLookup = [];
            try {
                const uCachePath = path.join(__dirname, 'meedco_users_cache.json');
                if (fs.existsSync(uCachePath)) {
                    const parsedUsers = JSON.parse(fs.readFileSync(uCachePath, 'utf8'));
                    if (Array.isArray(parsedUsers)) usersLookup = parsedUsers;
                }
            } catch (_) {}

            if (usersLookup.length === 0) {
                const uRes = await unifiedClient.apiMeedcoRequest(
                    '/Users/GetDropDownChargesUserOnly',
                    'POST',
                    { pageSize: 500, pageNumber: 1, searchCriteria: '', filter: { searchCriteria: '' } },
                    false,
                    5000
                ).catch(() => null);
                if (Array.isArray(uRes?.data)) usersLookup = uRes.data;
            }

            // جلب مراكز الشحن للإدارة العامة لمطابقة rechargeCenterId الصحيح لكل محصل
            let rechargeCenters = [];
            if (pubId) {
                const rcRes = await unifiedClient.apiMeedcoRequest(`/RechargeCenter/GetByPublicAdminId/${pubId}`, 'GET', null, false, 3500).catch(() => null);
                if (Array.isArray(rcRes?.data)) rechargeCenters = rcRes.data;
            }

            const resolveRechargeCenterId = (subAdminLabel) => {
                if (subAdminLabel && rechargeCenters.length > 0) {
                    const cleanSub = String(subAdminLabel).replace(/هندسة|مركز شحن|إدارة|\d+|-->/g, '').trim();
                    const hit = rechargeCenters.find(rc => {
                        const rcName = String(rc?.name || '').replace(/هندسة|مركز شحن|إدارة|\d+|-->/g, '').trim();
                        return rcName && cleanSub && (isArabicMatch(rcName, cleanSub) || rcName.includes(cleanSub) || cleanSub.includes(rcName));
                    });
                    if (hit?.id) return String(hit.id);
                }
                return defaultRechargeCenterId || (rechargeCenters[0]?.id ? String(rechargeCenters[0].id) : null);
            };

            const resolveMeedcoUserId = (targetName) => {
                const cleanTarget = String(targetName || '').replace(/\s+/g, ' ').trim();
                if (!cleanTarget || !Array.isArray(usersLookup)) return null;
                const exact = usersLookup.find(x => isArabicMatch(String(x?.name || x?.fullName || x?.userName || ''), cleanTarget));
                if (exact?.id) return String(exact.id);
                return null;
            };

            const prevYmd = shiftYmd(fromDateStr, -1);
            const batchSize = 5;
            for (let i = 0; i < candidates.length; i += batchSize) {
                const slice = candidates.slice(i, i + batchSize);
                await Promise.all(slice.map(async (u) => {
                    try {
                        const uid = resolveMeedcoUserId(u.userName);
                        if (!uid) return;
                        out.meedcoUserIdByName.set(u.userName, uid);
                        const rcId = resolveRechargeCenterId(u.subAdmin || u.branch);
                        const lpRes = await unifiedClient.apiMeedcoRequest(
                            '/SupplyStorage/GetLastPaiedAmount',
                            'POST',
                            {
                                dateLastPaid: fromDateStr,
                                userId: uid,
                                rechargeCenterId: rcId,
                                publicAdministrationId: pubId || null
                            },
                            false,
                            4500
                        ).catch(() => null);
                        const st = Number(lpRes?.status || 0);
                        if (st >= 200 && st < 300 && lpRes?.data !== undefined && lpRes?.data !== null && !isNaN(Number(lpRes.data))) {
                            out.verifiedAny = true;
                            const remD = Math.max(0, roundToTwo(Number(lpRes.data)));
                            let remPrev = null;
                            // إذا كان المتبقي التراكمي >= مبيعات اليوم، نفحص رصيد اليوم السابق لعزل متأخرات ما قبل اليوم بدقة
                            if (remD >= Number(u?.meedco?.amount || 0)) {
                                const prevRes = await unifiedClient.apiMeedcoRequest(
                                    '/SupplyStorage/GetLastPaiedAmount',
                                    'POST',
                                    {
                                        dateLastPaid: prevYmd,
                                        userId: uid,
                                        rechargeCenterId: rcId,
                                        publicAdministrationId: pubId || null
                                    },
                                    false,
                                    3500
                                ).catch(() => null);
                                const pst = Number(prevRes?.status || 0);
                                if (pst >= 200 && pst < 300 && prevRes?.data !== undefined && prevRes?.data !== null && !isNaN(Number(prevRes.data))) {
                                    remPrev = Math.max(0, roundToTwo(Number(prevRes.data)));
                                }
                            }
                            out.lastPaidRemainingByUser.set(u.userName, { remD, remPrev });
                        }
                    } catch (_) {}
                }));
            }
        }
    } catch (e) {
        console.warn('[ReportSync] Live MEEDCO settlements fetch warning:', e.message);
    }
    return out;
}

/**
 * التقرير الشامل والمفصل لجميع المستخدمين والبرامج مع دعم البحث بفترة (من تاريخ إلى تاريخ) والإدارة
 */
async function getComprehensiveDailyReport(fromDateStr, toDateStr, branchFilter) {
    if (!fromDateStr) {
        fromDateStr = getLocalYmd();
    }
    if (!toDateStr) {
        toDateStr = fromDateStr;
    }

    // بناء قائمة التواريخ ضمن النطاق باستخدام حساب UTC آمن بلا انحراف للتوقيت الصيفي
    const dateList = [];
    if (fromDateStr <= toDateStr) {
        let curYmd = fromDateStr.slice(0, 10);
        const endYmd = toDateStr.slice(0, 10);
        let cnt = 0;
        while (curYmd <= endYmd && cnt < 60) {
            dateList.push(curYmd);
            curYmd = shiftYmd(curYmd, 1);
            cnt++;
        }
    }
    if (dateList.length === 0) dateList.push(fromDateStr.slice(0, 10));

    // جلب بيانات البرامج لكافة أيام الفترة (المنظومة الموحدة، إسكرا، والمعصرة آلياً)
    const dayResults = await Promise.all(dateList.map(async (d) => {
        const [meedcoRes, iskraRes, maasaraRes] = await Promise.all([
            fetchMeedcoDailySales(d),
            fetchIskraDailySales(d),
            fetchMaasaraDailySales(d)
        ]);
        return { date: d, meedco: meedcoRes, iskra: iskraRes, maasara: maasaraRes };
    }));
    const sourceWarnings = dayResults.flatMap(day => [
        { source: 'MEEDCO', data: day.meedco },
        { source: 'المعصرة', data: day.maasara },
        { source: 'إسكرا', data: day.iskra }
    ].flatMap(({ source, data }) => {
        if (!data || data.success === false || data.connected === false) {
            return [{ source, date: day.date, message: data?.error || 'تعذر الاتصال المباشر بالمنظومة' }];
        }
        return data.isCached
            ? [{ source, date: day.date, message: 'تم استخدام بيانات محفوظة؛ لم يكتمل التحديث المباشر' }]
            : [];
    }));

    // قراءة كافة الحافظات المحفوظة ضمن الفترة
    let portfolios = [];
    const storePath = path.join(__dirname, 'supply_portfolios_store.json');
    try {
        if (fs.existsSync(storePath)) {
            portfolios = JSON.parse(fs.readFileSync(storePath, 'utf8')) || [];
        }
    } catch (e) {}

    const rangePortfolios = portfolios.filter(p => p.date >= fromDateStr && p.date <= toDateStr);

    // تجميع المستخدمين
    const usersMap = new Map();

    const getOrCreateUser = (name) => {
        const cleanName = (name || '').replace(/\s+/g, ' ').trim();
        if (!cleanName) return null;
        
        for (const [key, val] of usersMap.entries()) {
            if (isArabicMatch(key, cleanName)) {
                return val;
            }
        }
        
        const newUser = {
            userName: cleanName,
            branch: 'هندسة بنى مزار شرق',
            subAdmin: 'بنى مزار شرق',
            meedco: { amount: 0, count: 0, items: [] },
            maasara: { amount: 0, count: 0, items: [] },
            iskra: { amount: 0, count: 0, items: [] },
            other: { amount: 0, count: 0 },
            totalSystemsAmount: 0,
            totalRechargesCount: 0,
            cashSupplied: 0,
            meedcoCashSupplied: 0,
            meedcoRemainingToSupply: null,
            meedcoSettlementVerified: false,
            _syncedLocalCash: 0,
            _unsyncedLocalCash: 0,
            portfoliosCount: 0,
            difference: 0,
            status: 'لم يتم التوريد'
        };
        usersMap.set(cleanName, newUser);
        return newUser;
    };

    // تفريغ وتجميع مبيعات الأيام (المنظومة الموحدة و Iskra)
    dayResults.forEach(dayRes => {
        // 1. MEEDCO
        if (dayRes.meedco && dayRes.meedco.success && Array.isArray(dayRes.meedco.users)) {
            dayRes.meedco.users.forEach(u => {
                const entry = getOrCreateUser(u.userName);
                if (entry) {
                    entry.meedco.amount = Math.round((entry.meedco.amount + (u.totalAmount || 0)) * 100) / 100;
                    entry.meedco.count += (u.rechargesCount || 0);
                    if (Array.isArray(u.items)) {
                        entry.meedco.items.push(...u.items);
                        // تحديد الإدارة الأساسية للمحصل حسب الإدارة الأكثر تكراراً بدلاً من أول عملية عشوائياً
                        const freq = {};
                        for (const it of entry.meedco.items) {
                            if (it.subAdmin) freq[it.subAdmin] = (freq[it.subAdmin] || 0) + 1;
                        }
                        const primarySub = Object.entries(freq).sort((a, b) => b[1] - a[1])[0]?.[0];
                        if (primarySub) {
                            entry.subAdmin = primarySub;
                            entry.branch = primarySub.includes('هندسة') ? primarySub : `هندسة ${primarySub}`;
                        }
                    }
                }
            });
        }

        // 2. Iskra
        if (dayRes.iskra && Array.isArray(dayRes.iskra.users)) {
            dayRes.iskra.users.forEach(u => {
                const entry = getOrCreateUser(u.userName);
                if (entry) {
                    entry.iskra.amount = Math.round((entry.iskra.amount + (u.totalAmount || 0)) * 100) / 100;
                    entry.iskra.count += (u.rechargesCount || 0);
                    if (Array.isArray(u.items) && u.items.length > 0) {
                        entry.iskra.items.push(...u.items);
                    }
                }
            });
        }
        // 3. Maasara (المعصرة الحية والتلقائية)
        if (dayRes.maasara && dayRes.maasara.success && Array.isArray(dayRes.maasara.users)) {
            dayRes.maasara.users.forEach(u => {
                const entry = getOrCreateUser(u.userName);
                if (entry) {
                    entry.maasara.amount = Math.round((entry.maasara.amount + (u.totalAmount || 0)) * 100) / 100;
                    entry.maasara.count += (u.rechargesCount || 0);
                    if (Array.isArray(u.items)) {
                        entry.maasara.items.push(...u.items);
                    }
                }
            });
        }
    });

    // 4. مطابقة مع الحافظات الفعلية المسجلة + حالة التصفية الحية من المنظومة الأساسية (MEEDCO)
    rangePortfolios.forEach(p => {
        const entry = getOrCreateUser(p.userName);
        if (entry) {
            const pCash = Number(p.totalCash || 0) || 0;
            if (p._pendingSync === true) entry._unsyncedLocalCash += pCash;
            else entry._syncedLocalCash += pCash;
            entry.cashSupplied += pCash;
            entry.portfoliosCount += 1;
            if (p.branch) {
                entry.branch = p.branch;
            }
            if (p.systems) {
                if (p.systems.other) {
                    entry.other.amount += Number(p.systems.other);
                }
            }
        }
    });

    // 4b. قراءة حالة التصفية والتوريد الفعلية من التطبيق الأساسي MEEDCO
    const preSettlementUsers = Array.from(usersMap.values());
    const liveSettlementData = await fetchMeedcoLiveSettlementsForRange(fromDateStr, toDateStr, preSettlementUsers);
    for (const [colName, pgBucket] of liveSettlementData.getPagedByUser.entries()) {
        let entry = getOrCreateUser(colName);
        if (!entry && pgBucket.userIds?.size) {
            for (const [uName, uid] of liveSettlementData.meedcoUserIdByName.entries()) {
                if (pgBucket.userIds.has(uid)) { entry = getOrCreateUser(uName); break; }
            }
        }
        if (entry) {
            entry.meedcoCashSupplied = Math.max(entry.meedcoCashSupplied || 0, pgBucket.amount);
            entry.meedcoSettlementVerified = true;
            if (entry.portfoliosCount === 0 && pgBucket.count > 0) entry.portfoliosCount = pgBucket.count;
        }
    }
    for (const [colName, info] of liveSettlementData.lastPaidRemainingByUser.entries()) {
        const entry = getOrCreateUser(colName);
        if (entry) {
            const mAmt = Number(entry.meedco?.amount || 0);
            const remD = Number(info?.remD ?? info ?? 0);
            const remPrev = info?.remPrev ?? null;
            let impliedSupplied = 0;
            if (remD <= 0.01) {
                impliedSupplied = mAmt;
            } else if (remD < mAmt) {
                impliedSupplied = roundToTwo(mAmt - remD);
            } else if (remPrev !== null && !isNaN(remPrev)) {
                impliedSupplied = roundToTwo(Math.max(0, (remPrev + mAmt) - remD));
            }
            entry.meedcoRemainingToSupply = remD;
            entry.meedcoSettlementVerified = true;
            entry.meedcoCashSupplied = Math.max(entry.meedcoCashSupplied || 0, impliedSupplied);
            if (entry.portfoliosCount === 0 && impliedSupplied > 0) entry.portfoliosCount = 1;
        }
    }
    Array.from(usersMap.values()).forEach(entry => {
        if (entry.meedcoSettlementVerified) {
            entry.cashSupplied = roundToTwo(Math.max(entry._syncedLocalCash || 0, entry.meedcoCashSupplied || 0) + (entry._unsyncedLocalCash || 0));
        } else {
            entry.cashSupplied = roundToTwo(entry.cashSupplied || 0);
        }
        delete entry._syncedLocalCash;
        delete entry._unsyncedLocalCash;
    });

    // 5. فلترة الإدارة إن وجدت
    let userList = Array.from(usersMap.values());
    if (branchFilter && branchFilter !== 'all') {
        const cleanBranch = branchFilter.trim().toLowerCase();
        userList = userList.filter(u => 
            (u.branch || '').toLowerCase().includes(cleanBranch) || 
            (u.subAdmin || '').toLowerCase().includes(cleanBranch)
        );
    }

    // 6. حساب الإجماليات والفروقات والحالة
    let grandMeedcoAmount = 0;
    let grandMeedcoCount = 0;
    let grandMaasaraAmount = 0;
    let grandMaasaraCount = 0;
    let grandIskraAmount = 0;
    let grandIskraCount = 0;
    let grandSystemsAmount = 0;
    let grandTotalRecharges = 0;
    let grandCashSupplied = 0;
    let grandDifference = 0;

    userList = userList.map(u => {
        u.totalSystemsAmount = Math.round((u.meedco.amount + u.maasara.amount + u.iskra.amount + u.other.amount) * 100) / 100;
        u.totalRechargesCount = u.meedco.count + u.maasara.count + u.iskra.count;
        u.difference = Math.round((u.cashSupplied - u.totalSystemsAmount) * 100) / 100;

        if (u.portfoliosCount === 0 && u.cashSupplied <= 0.01) {
            u.status = 'لم يتم التوريد';
        } else if (Math.abs(u.difference) < 0.01) {
            u.status = 'مطابق 100%';
        } else if (u.difference > 0) {
            u.status = 'زيادة توريد';
        } else {
            u.status = 'عجز توريد';
        }

        grandMeedcoAmount += u.meedco.amount;
        grandMeedcoCount += u.meedco.count;
        grandMaasaraAmount += u.maasara.amount;
        grandMaasaraCount += u.maasara.count;
        grandIskraAmount += u.iskra.amount;
        grandIskraCount += u.iskra.count;
        grandSystemsAmount += u.totalSystemsAmount;
        grandTotalRecharges += u.totalRechargesCount;
        grandCashSupplied += u.cashSupplied;
        grandDifference += u.difference;

        return u;
    });

    const result = {
        success: true,
        date: fromDateStr === toDateStr ? fromDateStr : `${fromDateStr} إلى ${toDateStr}`,
        fromDate: fromDateStr,
        toDate: toDateStr,
        branch: branchFilter || 'all',
        cachedAt: new Date().toISOString(),
        sourceWarnings,
        summary: {
            totalUsersCount: userList.length,
            grandMeedcoAmount: Math.round(grandMeedcoAmount * 100) / 100,
            grandMeedcoCount: grandMeedcoCount,
            grandMaasaraAmount: Math.round(grandMaasaraAmount * 100) / 100,
            grandMaasaraCount: grandMaasaraCount,
            grandIskraAmount: Math.round(grandIskraAmount * 100) / 100,
            grandIskraCount: grandIskraCount,
            grandSystemsAmount: Math.round(grandSystemsAmount * 100) / 100,
            grandTotalRecharges: grandTotalRecharges,
            grandCashSupplied: Math.round(grandCashSupplied * 100) / 100,
            grandDifference: Math.round(grandDifference * 100) / 100,
            meedcoSettlementVerified: Boolean(liveSettlementData.verifiedAny),
            meedcoUserPaidSupply: liveSettlementData.userPaidSupplyFlag
        },
        users: userList
    };

    // حفظ في cache للعرض الفوري في المرات القادمة
    try {
        const cacheKey = `comprehensive_${fromDateStr}_${toDateStr}_${branchFilter || 'all'}`;
        const cacheFile = path.join(CACHE_DIR, `${cacheKey}.json`);
        fs.writeFileSync(cacheFile, JSON.stringify(result, null, 2), 'utf8');
    } catch (e) {
        console.warn('[ReportSync] Failed to save comprehensive cache:', e.message);
    }

    return result;
}

let _lastPrewarmAt = 0;
function prewarmDailyProgramsCache(targetUserName = 'default') {
    const now = Date.now();
    if (now - _lastPrewarmAt < 90 * 1000) return;
    _lastPrewarmAt = now;
    const today = getLocalYmd();
    void getUserDailyPrograms(today, targetUserName || 'default', today, true, { forceSync: false }).catch(() => null);
}

module.exports = {
    fetchMeedcoDailySales,
    fetchActiveMeedcoCashiersForScope,
    fetchMaasaraDailySales,
    fetchIskraDailySales,
    getUserDailyPrograms,
    getComprehensiveDailyReport,
    getComprehensiveReportFromCache,
    prewarmDailyProgramsCache
};
