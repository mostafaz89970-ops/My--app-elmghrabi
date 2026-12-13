/**
 * maasaraClient.js
 * عميل الاتصال الآلي المباشر بمنظومة المعصرة (http://200.1.1.240:5050)
 * يعمل تلقائياً بالكامل في الخلفية لجلب مبيعات وشحنات المحصلين حسب التاريخ
 * يماثل تماماً آلية عمل المنظومة الموحدة
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const WebSocket = require('ws');

const WS_URL = 'ws://127.0.0.1:5001/v1';
const CONFIG_FILE = path.join(__dirname, 'maasara_config.json');
const MEEDCO_CONFIG_FILE = path.join(__dirname, 'meedco_config.json');
const CACHE_DIR = path.join(__dirname, 'reports_cache');
const CUSTOMERS_CACHE_FILE = path.join(__dirname, 'maasara_customers_cache.json');
const MAASARA_HOST = '200.1.1.240';
const MAASARA_PORT = 5050;

const MAASARA_SECTOR_MAP = [
    { id: '3', match: 'المنيا جنوب' },
    { id: '4', match: 'اسيوط جنوب' },
    { id: '5', match: 'الفيوم' },
    { id: '6', match: 'بنى سويف' },
    { id: '7', match: 'الوادى الجديد' },
    { id: '8', match: 'المنيا شمال' },
    { id: '9', match: 'اسيوط شمال' }
];

function mapSectorNameToMaasaraId(sectorName = '') {
    const clean = String(sectorName || '').replace(/^\d+\s*-->\s*/, '').trim();
    const found = MAASARA_SECTOR_MAP.find(s => clean.includes(s.match) || s.match.includes(clean));
    return found ? found.id : '8';
}

function extractDeptCode(subAdminName = '') {
    const m = String(subAdminName || '').trim().match(/^(\d+)/);
    return m ? m[1] : '';
}

if (!fs.existsSync(CACHE_DIR)) {
    try { fs.mkdirSync(CACHE_DIR, { recursive: true }); } catch (e) {}
}

let _session = {
    cookieJar: {},
    validUntil: 0,
    lastError: null,
    userId: null
};

function readMeedcoCfgSafe() {
    try {
        if (fs.existsSync(MEEDCO_CONFIG_FILE)) {
            return JSON.parse(fs.readFileSync(MEEDCO_CONFIG_FILE, 'utf8'));
        }
    } catch (_) {}
    return null;
}

function getMaasaraConfig() {
    let saved = {};
    try {
        if (fs.existsSync(CONFIG_FILE)) {
            saved = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) || {};
        }
    } catch (e) {}

    const mCfg = readMeedcoCfgSafe();
    const useUnified = saved.unified !== false;
    const defaultUnifiedUser = (mCfg && mCfg.username) || saved.userId || 'امين عمر محمد';
    const defaultMaasaraPwd = saved.password || '112233';
    if (useUnified) {
        const cleanSector = String((mCfg && mCfg.sectorName) || saved.sectorName || '').replace(/^\d+\s*-->\s*/, '').trim() || 'المنيا شمال';
        const deptCode = extractDeptCode(mCfg && mCfg.subAdminName) || String(saved.departmentId || '526');
        const cleanDept = String((mCfg && mCfg.subAdminName) || saved.departmentName || '').replace(/^\d+\s*-->\s*/, '').trim() || 'بنى مزار شرق';
        return {
            unified: true,
            sectorId: mapSectorNameToMaasaraId(cleanSector),
            sectorName: cleanSector,
            departmentId: deptCode,
            departmentName: cleanDept,
            userId: defaultUnifiedUser,
            password: defaultMaasaraPwd,
            lastLogin: saved.lastLogin || null
        };
    }

    return {
        unified: false,
        sectorId: String(saved.sectorId || '8'),
        sectorName: saved.sectorName || 'المنيا شمال',
        departmentId: String(saved.departmentId || '526'),
        departmentName: saved.departmentName || 'بنى مزار شرق',
        userId: saved.userId || defaultUnifiedUser,
        password: defaultMaasaraPwd,
        lastLogin: saved.lastLogin || null
    };
}

function saveMaasaraConfig(cfg) {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
}

function syncCredentialsFromUnifiedLogin(credentials = {}) {
    const current = getMaasaraConfig();
    const sectorName = String(credentials.sectorName || current.sectorName || '').replace(/^\d+\s*-->\s*/, '').trim();
    const deptCode = extractDeptCode(credentials.subAdminName) || String(credentials.departmentId || current.departmentId || '526');
    const deptName = String(credentials.subAdminName || current.departmentName || '').replace(/^\d+\s*-->\s*/, '').trim();
    const incomingUser = String(credentials.username || current.userId || '').trim();
    const sameUser = Boolean(incomingUser && current.userId && incomingUser === String(current.userId).trim());
    const preservedPassword = (sameUser && current.password && current.password === '112233')
        ? current.password
        : (credentials.password !== undefined ? String(credentials.password) : (current.password || '112233'));
    const nextCfg = {
        unified: true,
        sectorId: sectorName ? mapSectorNameToMaasaraId(sectorName) : (credentials.sectorId || current.sectorId || '8'),
        sectorName: sectorName || current.sectorName || 'المنيا شمال',
        departmentId: deptCode,
        departmentName: deptName || current.departmentName || 'بنى مزار شرق',
        userId: incomingUser,
        password: preservedPassword,
        lastLogin: current.lastLogin || null
    };
    saveMaasaraConfig(nextCfg);
    if (!sameUser || !preservedPassword || preservedPassword !== current.password) {
        _session.cookieJar = {};
        _session.validUntil = 0;
        _session.lastError = null;
    }
    return nextCfg;
}

function getMaasaraStatus() {
    const cfg = getMaasaraConfig();
    const isConnected = Boolean(_session.validUntil > Date.now() && _session.cookieJar['.AspNet.ApplicationCookie']);
    return {
        connected: isConnected,
        unified: Boolean(cfg.unified),
        user: _session.userId || cfg.userId || '',
        sectorId: cfg.sectorId,
        sectorName: cfg.sectorName,
        departmentId: cfg.departmentId,
        departmentName: cfg.departmentName,
        host: `http://${MAASARA_HOST}:${MAASARA_PORT}`,
        validUntil: isConnected ? new Date(_session.validUntil).toISOString() : null,
        lastError: isConnected ? null : (_session.lastError || null)
    };
}

function httpReq(options, postBody, retryCount = 1) {
    return new Promise((resolve, reject) => {
        const reqOpts = {
            hostname: MAASARA_HOST,
            port: MAASARA_PORT,
            method: options.method || 'GET',
            path: options.path,
            headers: {
                'Host': `${MAASARA_HOST}:${MAASARA_PORT}`,
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
                'Accept': options.accept || '*/*',
                'Connection': 'close',
                ...(options.headers || {})
            },
            timeout: Number(options.timeout) || 20000
        };
        if (postBody) {
            reqOpts.headers['Content-Type'] = options.contentType || 'application/json';
            reqOpts.headers['Content-Length'] = Buffer.byteLength(postBody);
        }
        const req = http.request(reqOpts, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', chunk => body += chunk);
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
        });
        req.on('error', (err) => {
            if (retryCount > 0) {
                setTimeout(() => {
                    httpReq(options, postBody, retryCount - 1).then(resolve).catch(reject);
                }, 500);
            } else {
                reject(err);
            }
        });
        req.on('timeout', () => {
            req.destroy();
            if (retryCount > 0) {
                setTimeout(() => {
                    httpReq(options, postBody, retryCount - 1).then(resolve).catch(reject);
                }, 500);
            } else {
                reject(new Error('Maasara request timeout'));
            }
        });
        if (postBody) req.write(postBody);
        req.end();
    });
}

function extractToken(html) {
    const m = html.match(/name="__RequestVerificationToken"[^>]*value="([^"]+)"/) ||
              html.match(/value="([^"]+)"[^>]*name="__RequestVerificationToken"/);
    return m ? m[1] : null;
}

function updateCookieJar(setCookieHeaders) {
    if (!setCookieHeaders) return;
    setCookieHeaders.forEach(c => {
        if (c.includes('01-Jan-1970')) {
            const name = c.split('=')[0].trim();
            delete _session.cookieJar[name];
            return;
        }
        const part = c.split(';')[0].trim();
        const idx = part.indexOf('=');
        if (idx > -1) {
            _session.cookieJar[part.slice(0, idx)] = part.slice(idx + 1);
        }
    });
}

function getCookieString() {
    return Object.entries(_session.cookieJar).map(([k, v]) => `${k}=${v}`).join('; ');
}

/**
 * تسجيل الدخول لمنظومة المعصرة والحصول على كوكي الجلسة
 */
let _sessionLoginPromise = null;
const MAASARA_DATA_CACHE_TTL_MS = 90 * 1000;
const _fullCustomerCache = new Map();
const _fullCustomerInFlight = new Map();
const _profileInfoCache = new Map();
const _profileInfoInFlight = new Map();
const _movementsCache = new Map();
const _debtsCache = new Map();

function invalidateMaasaraAccountCache(idOrTerm) {
    if (!idOrTerm) {
        _fullCustomerCache.clear();
        _profileInfoCache.clear();
        _movementsCache.clear();
        _debtsCache.clear();
        return;
    }
    const raw = String(idOrTerm).trim();
    const accId = extractMaasaraAccountId(raw) || raw;
    for (const map of [_fullCustomerCache, _profileInfoCache, _movementsCache, _debtsCache]) {
        for (const k of Array.from(map.keys())) {
            if (String(k) === accId || String(k).startsWith(`${accId}:`) || String(k) === raw) {
                map.delete(k);
            }
        }
    }
}

async function ensureSession(forceFresh = false) {
    if (!forceFresh && _session.validUntil > Date.now() && _session.cookieJar['.AspNet.ApplicationCookie']) {
        return getCookieString();
    }
    if (!forceFresh && _sessionLoginPromise) {
        return _sessionLoginPromise;
    }

    const doLogin = async () => {
        const cfg = getMaasaraConfig();
        if (!cfg.userId || !cfg.password) {
            _session.lastError = 'يرجى إدخال اسم المستخدم وكلمة المرور في بوابة الدخول الموحد.';
            throw new Error(_session.lastError);
        }

        const attemptWithPassword = async (pwd) => {
            const loginPage = await httpReq({ path: '/Account/Login', method: 'GET', accept: 'text/html' });
            updateCookieJar(loginPage.headers['set-cookie']);

            const token = extractToken(loginPage.body);
            if (!token) {
                return { ok: false, error: 'تعذر استخراج رمز الحماية من صفحة تسجيل الدخول للمعصرة' };
            }

            const formParams = new URLSearchParams({
                __RequestVerificationToken: token,
                SectorId: String(cfg.sectorId || '8'),
                DepartmentId: String(cfg.departmentId || '526'),
                UserName: String(cfg.userId),
                Password: String(pwd),
                RememberMe: 'false'
            }).toString();

            const loginResp = await httpReq({
                path: '/Account/Login',
                method: 'POST',
                contentType: 'application/x-www-form-urlencoded',
                headers: {
                    'Cookie': getCookieString(),
                    'Referer': `http://${MAASARA_HOST}:${MAASARA_PORT}/Account/Login`
                }
            }, formParams);

            updateCookieJar(loginResp.headers['set-cookie']);
            if (_session.cookieJar['.AspNet.ApplicationCookie']) {
                return { ok: true, usedPassword: pwd };
            }
            const htmlErr = (loginResp.body || '').match(/field-validation-error[^>]*>([^<]+)<\/span>/)?.[1]
                || (loginResp.body || '').match(/validation-summary-errors[\s\S]*?<li[^>]*>([^<]+)<\/li>/)?.[1];
            return {
                ok: false,
                error: htmlErr ? htmlErr.trim() : 'فشل تسجيل الدخول لمنظومة المعصرة — تأكد من مطابقة كلمة المرور في المعصرة'
            };
        };

        let res = await attemptWithPassword(cfg.password);
        if (!res.ok && String(cfg.password) !== '112233' && /كلمة المرور/i.test(String(res.error || ''))) {
            const fallbackRes = await attemptWithPassword('112233');
            if (fallbackRes.ok) {
                res = fallbackRes;
                cfg.password = '112233';
            }
        }

        if (!res.ok) {
            _session.lastError = res.error;
            _session.validUntil = 0;
            throw new Error(res.error);
        }

        // الجلسة صالحة لمدة 60 دقيقة
        _session.validUntil = Date.now() + 60 * 60 * 1000;
        _session.lastError = null;
        _session.userId = cfg.userId;
        cfg.lastLogin = new Date().toISOString();
        saveMaasaraConfig(cfg);
        console.log('[Maasara] Login successful (unified user:', cfg.userId + ').');
        return getCookieString();
    };

    _sessionLoginPromise = doLogin().finally(() => {
        _sessionLoginPromise = null;
    });
    return _sessionLoginPromise;
}

async function discoverMaasaraRoutes() {
    const authCookie = await ensureSession();
    const home = await httpReq({
        path: '/Home/Index',
        method: 'GET',
        accept: 'text/html',
        headers: { 'Cookie': authCookie }
    });
    const links = Array.from(new Set(((home.body || '').match(/href="\/[^"#?][^"]*"/g) || []).map(x => x.slice(6, -1))));
    const scripts = Array.from(new Set(((home.body || '').match(/src="[^"]+\.js[^"]*"/g) || []).map(x => x.slice(5, -1))));
    return {
        success: true,
        status: home.status,
        links,
        scripts
    };
}

/**
 * جلب تقرير مبيعات وشحنات المعصرة لليوم المحدد آلياً
 * @param {string} dateStr تاريخ البداية (صيغة YYYY-MM-DD)
 * @param {string} toDateStr تاريخ النهاية اختياري (إن لم يحدد يقرأ اليوم المحدد فقط)
 */
function getLocalYmd(date = new Date()) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

async function fetchDailyReport(dateStr, toDateStr = null) {
    if (!dateStr || dateStr.toLowerCase() === 'all') {
        dateStr = getLocalYmd();
    }
    const fromDate = String(dateStr).trim().slice(0, 10);
    const toDate = toDateStr ? String(toDateStr).trim().slice(0, 10) : fromDate;

    const cacheKey = fromDate === toDate ? fromDate : `${fromDate}_${toDate}`;
    const cacheFile = path.join(CACHE_DIR, `maasara_${cacheKey}.json`);

    try {
        let authCookie = await ensureSession();

        // 1. جلب كشف الشحنات التفصيلي لكافة المستخدمين والمحصلين
        const detailedPayload = JSON.stringify({
            Page: 1,
            Sort: '',
            ItemsPerPage: '5000',
            FromDate: fromDate,
            ToDate: toDate,
            Orderstatus: 'شحنة ناجحة'
        });

        let detailedResp = await httpReq({
            path: '/Contract/GetAllCustomersRechargeReportWithPointOfSale',
            method: 'POST',
            contentType: 'application/json',
            headers: {
                'Cookie': authCookie,
                'Referer': `http://${MAASARA_HOST}:${MAASARA_PORT}/Reports/CustomerRechargeByUsers`
            }
        }, detailedPayload);

        // إذا كانت الجلسة منتهية، أعد تسجيل الدخول مرة أخرى
        if (detailedResp.status === 302 || detailedResp.status === 401 || (detailedResp.body && detailedResp.body.includes('/Account/Login'))) {
            console.log('[Maasara] Session expired, re-authenticating...');
            authCookie = await ensureSession(true);
            detailedResp = await httpReq({
                path: '/Contract/GetAllCustomersRechargeReportWithPointOfSale',
                method: 'POST',
                contentType: 'application/json',
                headers: {
                    'Cookie': authCookie,
                    'Referer': `http://${MAASARA_HOST}:${MAASARA_PORT}/Reports/CustomerRechargeByUsers`
                }
            }, detailedPayload);
        }

        const userItemsMap = {};
        try {
            const dData = JSON.parse(detailedResp.body);
            if (dData && dData.Success && dData.Result && Array.isArray(dData.Result.Items)) {
                dData.Result.Items.forEach(it => {
                    const uName = (it.OrderCreator || '').trim();
                    if (!uName) return;
                    // استبعاد عمليات الشحن الآجل والشيكات وإذن الدفع وسحب الشحنة لأنها لا تدخل في المطلوب توريده
                    const payMethod = String(it.PaymentMethod || '').trim();
                    if (/اجل|آجل|شيك|سحب\s*شحنة|اذن\s*دفع|إذن\s*دفع/i.test(payMethod)) return;
                    if (!userItemsMap[uName]) userItemsMap[uName] = [];
                    const rawAmt = Number(it.TotalAmount) || 0;
                    const txAmt = Math.round((rawAmt > 0 ? rawAmt : (Number(it.NetAmount) || 0)) * 100) / 100;
                    if (txAmt <= 0) return;
                    userItemsMap[uName].push({
                        meterNumber: String(it.SerialNumber || '').trim(),
                        customerName: String(it.CustomerCodyName || it.Name || it.CustomerCode || '').trim(),
                        subAdmin: String(it.Department || it.PointOfSaleName || '').trim(),
                        receiptNumber: String(it.OrderSequence || it.orderID || it.FawryFCRN || '').trim(),
                        paymentTime: String(it.TransactionDate || '').replace('T', ' ').trim(),
                        paymentDate: (it.TransactionDate ? it.TransactionDate.slice(0, 10) : fromDate),
                        paymentMethod: payMethod || 'نقدي',
                        amount: txAmt
                    });
                });
            }
        } catch (e) {
            console.warn('[Maasara] Failed to parse detailed transactions:', e.message);
        }

        // 2. جلب التقرير التجميعي الإجمالي للتأكد من شمول كافة المحصلين
        const totallyPayload = JSON.stringify({
            Page: 1,
            Sort: '',
            ItemsPerPage: '1000',
            SearchType: '1',
            FromDate: fromDate,
            ToDate: toDate,
            IsPrepeared: '2'
        });

        let repResp = await httpReq({
            path: '/Contract/GetAllCustomersRechargeReportWithPointOfSaleTotally',
            method: 'POST',
            contentType: 'application/json',
            headers: {
                'Cookie': authCookie,
                'Referer': `http://${MAASARA_HOST}:${MAASARA_PORT}/Reports/CustomersRechargesTotalPaymentByUser`
            }
        }, totallyPayload);

        const usersMap = {};

        try {
            const data = JSON.parse(repResp.body);
            if (data && data.Success && data.Result && Array.isArray(data.Result.Items)) {
                data.Result.Items.forEach(it => {
                    const uName = (it.OrderCreator || '').trim();
                    if (!uName) return;
                    // المطابقة الدقيقة لعمود "المطلوب توريده" في تقرير المعصرة (النقدي + أقساط نقدية - المستقطعات غير النقدية، بدون الآجل)
                    const mustSupplyRaw = (Number(it.TotalPayDebitLogsAmountCash) || 0)
                        + (Number(it.TotalAmount) || 0)
                        - (
                            (Number(it.TotalDue) || 0)
                            + (Number(it.TotalPullRecharge) || 0)
                            + (Number(it.TotalCheque) || 0)
                            + (Number(it.TotalEPaymentPermission) || 0)
                            + (Number(it.TotalMFP) || 0)
                        );
                    const totalAmt = Math.max(0, Math.round(mustSupplyRaw * 100) / 100);
                    const netAmt = Math.round((Number(it.NetAmount) || 0) * 100) / 100;
                    const cashItems = userItemsMap[uName] || [];
                    const count = cashItems.length > 0 ? cashItems.length : (Number(it.RechargesCount) || 0);
                    if (totalAmt > 0 || count > 0) {
                        if (!usersMap[uName]) {
                            usersMap[uName] = {
                                userName: uName,
                                totalAmount: totalAmt,
                                netAmount: netAmt,
                                rechargesCount: count,
                                branch: it.PointOfSaleName || 'بنى مزار شرق',
                                items: cashItems
                            };
                        } else {
                            usersMap[uName].totalAmount = Math.round((usersMap[uName].totalAmount + totalAmt) * 100) / 100;
                            usersMap[uName].netAmount = Math.round((usersMap[uName].netAmount + netAmt) * 100) / 100;
                            if (cashItems.length === 0) {
                                usersMap[uName].rechargesCount += (Number(it.RechargesCount) || 0);
                            }
                        }
                    }
                });
            }
        } catch (_) {}

        // دمج المحصلين الذين وردت لهم شحنات نقدية تفصيلية ولم يظهروا في التجميعي
        for (const [uName, itms] of Object.entries(userItemsMap)) {
            if (!itms || itms.length === 0) continue;
            const uTotal = Math.round(itms.reduce((acc, x) => acc + (Number(x.amount) || 0), 0) * 100) / 100;
            if (!usersMap[uName]) {
                usersMap[uName] = {
                    userName: uName,
                    totalAmount: uTotal,
                    netAmount: uTotal,
                    rechargesCount: itms.length,
                    branch: itms[0]?.subAdmin || 'بنى مزار شرق',
                    items: itms
                };
            } else if (!usersMap[uName].items || usersMap[uName].items.length === 0) {
                usersMap[uName].items = itms;
            }
        }

        const users = Object.values(usersMap);
        if (users.length > 0) {
            const totalAmount = Math.round(users.reduce((s, u) => s + u.totalAmount, 0) * 100) / 100;
            const totalRecharges = users.reduce((s, u) => s + u.rechargesCount, 0);

            const result = {
                success: true,
                connected: true,
                targetDate: dateStr,
                totalUsers: users.length,
                totalRecharges: totalRecharges,
                totalAmount: totalAmount,
                users: users,
                fetchedAt: new Date().toISOString()
            };

            // حفظ في الكاش
            try {
                fs.writeFileSync(cacheFile, JSON.stringify(result, null, 2), 'utf8');
            } catch (e) {}

            return result;
        } else {
            console.warn('[Maasara] API returned unhandled data format:', data);
        }
    } catch (err) {
        console.warn(`[Maasara] Live fetch failed for date ${dateStr}: ${err.message}`);
    }

    // fallback للكاش المحلي إذا تعذر الاتصال المباشر
    if (fs.existsSync(cacheFile)) {
        try {
            const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
            cached.isCached = true;
            return cached;
        } catch (e) {}
    }

    return {
        success: false,
        connected: false,
        targetDate: dateStr,
        totalUsers: 0,
        totalRecharges: 0,
        totalAmount: 0,
        users: []
    };
}

// ============================================================================
// Maasara Unified Bridge: Customers, Smart Cards, Charging, Debts & Control
// ============================================================================

const MAASARA_OPERATION_LOG_MAP = {
    1: 'تجهيز وتعاقد عداد',
    2: 'شحن كارت عداد',
    3: 'تغيير عداد',
    4: 'قراءة كارت مشترك (فحص/تهيئة)',
    5: 'كارت بديل',
    6: 'إزالة رصيد ابتدائي',
    7: 'تصفير عداد',
    8: 'إغلاق حساب',
    9: 'إعادة شحن ملغاة'
};

let _customersCache = {
    loaded: false,
    items: [],
    byAccountId: new Map(),
    byCode: new Map(),
    byMeter: new Map(),
    syncedAt: null,
    totalServerItems: 0,
    syncing: false,
    syncedPages: 0,
    totalPages: 0
};

let _lastReadRechargeSession = null; // { accountId, customerCode, meterNumber, meterPayload, cardUuid, generationType, rechargeData, ts }
let _lastReadControlSession = null;  // { cardId, empId, startDate, expiryDate, meterPayload, isCollection, card, ts }

function isMaasaraId(val) {
    return /^MAASARA-/i.test(String(val || '').trim());
}

function extractMaasaraAccountId(val) {
    const s = String(val || '').trim();
    const m = s.match(/^MAASARA-(?:ACC-|DEBT-)?(\d+)$/i);
    if (m) return m[1];
    return /^\d+$/.test(s) ? s : null;
}

function isMaasaraCustomer(obj) {
    if (!obj || typeof obj !== 'object') return false;
    if (String(obj.sourceSystem || '').toLowerCase() === 'maasara') return true;
    if (isMaasaraId(obj.id) || isMaasaraId(obj.customerId)) return true;
    if (obj.maasaraAccountId) return true;
    // Explicit MEEDCO GUID subscriber without maasara sourceSystem belongs to MEEDCO even if meter vendor is 5
    const rawId = String(obj.id || obj.customerId || '').trim();
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(rawId)) return false;
    if (Number(obj.meterCompanyCode || obj.vendorId) === 5) return true;
    const comp = String(obj.meterCompanyName || obj.companyName || '').trim();
    return comp.includes('المعصرة') || comp.toLowerCase().includes('maasara');
}

function extractMaasaraMessage(parsed, fallback = '') {
    if (!parsed) return fallback;
    if (typeof parsed === 'string') return parsed.trim() || fallback;
    if (parsed.Result && typeof parsed.Result === 'string' && parsed.Success === false) return parsed.Result;
    if (parsed.Message || parsed.message) return String(parsed.Message || parsed.message);
    if (parsed.ErrorMessage || parsed.errorMessage) return String(parsed.ErrorMessage || parsed.errorMessage);
    if (parsed.Result?.ReasonPhrase) return String(parsed.Result.ReasonPhrase);
    return fallback;
}

async function maasaraApi(method, apiPath, body = null, { timeoutMs = 20000, isRetry = false } = {}) {
    const cookie = await ensureSession(false);
    const payloadStr = body !== null && body !== undefined
        ? (typeof body === 'string' ? body : JSON.stringify(body))
        : null;

    const resp = await httpReq({
        path: apiPath,
        method: method || 'GET',
        accept: 'application/json, text/plain, */*',
        contentType: 'application/json;charset=UTF-8',
        timeout: timeoutMs,
        headers: {
            'Cookie': cookie,
            'X-Requested-With': 'XMLHttpRequest',
            'Referer': `http://${MAASARA_HOST}:${MAASARA_PORT}/`
        }
    }, payloadStr, 0);

    const loc = String(resp.headers?.location || '');
    const isAuthRedirect = resp.status === 401 || (resp.status === 302 && loc.includes('/Account/Login'));
    if (isAuthRedirect && !isRetry) {
        await ensureSession(true);
        return maasaraApi(method, apiPath, body, { timeoutMs, isRetry: true });
    }

    if (resp.status >= 400) {
        return {
            ok: false,
            status: resp.status,
            data: null,
            raw: resp.body,
            message: `خطأ من خادم المعصرة (HTTP ${resp.status})`
        };
    }

    try {
        const json = JSON.parse(resp.body);
        const ok = json && (json.Success === true || (json.Success !== false && json.Result !== undefined));
        return {
            ok,
            status: resp.status,
            data: json && json.Result !== undefined ? json.Result : json,
            raw: json,
            message: extractMaasaraMessage(json, ok ? 'تمت العملية بنجاح' : 'تعذر تنفيذ الطلب في منظومة المعصرة')
        };
    } catch (_) {
        const htmlErr = (resp.body || '').match(/<title>([^<]+)<\/title>/i)?.[1] || '';
        return {
            ok: false,
            status: resp.status,
            data: null,
            raw: resp.body,
            message: htmlErr || 'استجابة غير متوقعة من خادم المعصرة'
        };
    }
}

function rebuildCustomersIndex() {
    _customersCache.byAccountId = new Map();
    _customersCache.byCode = new Map();
    _customersCache.byMeter = new Map();
    for (const item of _customersCache.items) {
        if (item.maasaraAccountId != null) {
            _customersCache.byAccountId.set(String(item.maasaraAccountId), item);
        }
        if (item.code) {
            _customersCache.byCode.set(String(item.code).trim(), item);
            const unpadded = String(item.code).replace(/^0+/, '');
            if (unpadded) _customersCache.byCode.set(unpadded, item);
        }
        if (item.meterNumber) {
            _customersCache.byMeter.set(String(item.meterNumber).trim(), item);
        }
    }
}

function ensureCustomersCacheLoaded() {
    if (_customersCache.loaded) return;
    _customersCache.loaded = true;
    try {
        if (fs.existsSync(CUSTOMERS_CACHE_FILE)) {
            const saved = JSON.parse(fs.readFileSync(CUSTOMERS_CACHE_FILE, 'utf8'));
            if (saved && Array.isArray(saved.items)) {
                _customersCache.items = saved.items;
                _customersCache.syncedAt = saved.syncedAt || null;
                _customersCache.totalServerItems = Number(saved.totalServerItems || saved.items.length);
                rebuildCustomersIndex();
            }
        }
    } catch (e) {
        console.warn('[Maasara] Failed loading customer cache:', e.message);
    }
}

function flushCustomersCache() {
    try {
        fs.writeFileSync(CUSTOMERS_CACHE_FILE, JSON.stringify({
            syncedAt: _customersCache.syncedAt || null,
            totalServerItems: _customersCache.totalServerItems || _customersCache.items.length,
            count: _customersCache.items.length,
            items: _customersCache.items
        }), 'utf8');
    } catch (e) {
        console.warn('[Maasara] Failed flushing customer cache:', e.message);
    }
}

function normalizeMaasaraCustomer(rawCust = {}, rawAcc = null) {
    const acc = rawAcc || (Array.isArray(rawCust.Accounts) && rawCust.Accounts[0]) || rawCust;
    const accId = acc.Id ?? acc.AccountId ?? rawCust.AccountId ?? '';
    const custId = acc.CustomerId ?? rawCust.Id ?? '';
    const meter = acc.Meter || {};
    const meterType = meter.MeterType || {};
    const tariff = acc.Tariff || {};
    const tariffType = tariff.TariffType || {};
    const org = acc.OrganizationStructure || acc.SmallOrganizationStructure || {};
    const cfg = getMaasaraConfig();

    const refAddr = acc.RefferenceAddress || [
        acc.DepartmentNo,
        acc.RegionNo != null ? String(acc.RegionNo).padStart(2, '0') : null,
        acc.DailyNo != null ? String(acc.DailyNo).padStart(2, '0') : null,
        acc.AccountNo != null ? String(acc.AccountNo).padStart(4, '0') : null,
        acc.BranchNo != null ? String(acc.BranchNo).padStart(2, '0') : '00'
    ].filter(v => v !== null && v !== undefined && v !== '').join('/');

    const seq = Number(meter.OrderSequence || acc.OrderSequence || 1);
    const code = String(acc.CustomerCode || rawCust.Code || '').trim();
    const meterNo = String(meter.SerialNumber || acc.MeterSerial || '').trim();
    const totalSysAmt = Number(acc.TotalAmountOnSystem ?? acc.TotalRechargeAmount ?? rawCust.totalRechargeAmount ?? 0);
    const totalMtrAmt = Number(acc.TotalAmountOnMeter ?? acc.TotalMeterRechargeAmount ?? rawCust.totalMeterRechargeAmount ?? 0);

    return {
        id: accId ? `MAASARA-${accId}` : `MAASARA-${code || meterNo || custId}`,
        maasaraAccountId: accId ? Number(accId) : null,
        maasaraCustomerId: custId ? Number(custId) : null,
        sourceSystem: 'maasara',
        code: code,
        codeNumber: code,
        name: String(rawCust.Name || acc.Customer?.Name || code || '-').trim(),
        customerName: String(rawCust.Name || acc.Customer?.Name || code || '-').trim(),
        nationalId: String(rawCust.NationalId || acc.Customer?.NationalId || ''),
        identityNumber: String(rawCust.NationalId || acc.Customer?.NationalId || ''),
        phone: String(rawCust.Phone || acc.Customer?.Phone || ''),
        meterNumber: meterNo,
        meterChassisNumber: meterNo,
        meterTypeId: meter.MeterTypeId || meterType.Id || null,
        meterTypeName: String(meterType.Name || 'عداد المعصرة'),
        meterModel: String(meterType.MeterTypeModel || meterType.Name || 'المعصرة'),
        meterCompanyName: 'المعصرة',
        meterCompanyCode: '5',
        companyName: 'المعصرة',
        vendorId: 5,
        generationType: String(acc.GenerationCardType || rawCust.GenerationCardType || meterType.MeterTypeClass || 'g1'),
        cardNumber: String(meter.CardNumber || acc.InitialCardNumber || ''),
        cardPrice: Number(meterType.CardPrice ?? 30),
        chargeSequence: seq,
        chargeSequenceOnMeter: seq,
        meterChargeSequence: seq,
        sequenceOnMeter: seq,
        totalRechargeAmount: totalSysAmt,
        totalSystemCharges: totalSysAmt,
        totalMeterRechargeAmount: totalMtrAmt,
        totalMeterCharges: totalMtrAmt,
        totalRechargeAmountOnMeter: totalMtrAmt,
        lastChargeDate: acc.LastRechargeDate || acc.FirstReadDate || acc.CreationTime || '',
        lastReadDate: acc.FirstReadDate || acc.LastRechargeDate || '',
        initializationDate: acc.InitializationDate || acc.FirstReadDate || acc.ContractingDate || acc.CreationTime || '',
        installationDate: acc.InstallationDate || acc.Meter?.InstallationDate || '',
        contractNumber: String(acc.ContractingNo || acc.AccountNo || ''),
        contractYear: String(acc.ContractingYear || ''),
        contractingDate: acc.ContractingDate || '',
        address: String(acc.Address || rawCust.Address || ''),
        accountRefrence: refAddr,
        accountNumberReferenceCustomer: refAddr,
        accountNumberCustomerFormatted: refAddr,
        sectorName: cfg.sectorName || 'المنيا شمال',
        publicAdministrationName: org.Name || cfg.departmentName || 'بنى مزار شرق',
        subAdministrationName: org.Name || cfg.departmentName || 'بنى مزار شرق',
        regionName: acc.RegionNo != null ? String(acc.RegionNo) : '',
        dailyName: acc.DailyNo != null ? String(acc.DailyNo) : '',
        activityName: String(tariff.Name || tariffType.Name || 'منزلي'),
        customerTypeName: acc.Issmallcustomer ? 'صغار مشتركين' : (acc.CustomerType?.Name || 'كبار مشتركين'),
        placeDescription: String(acc.BuildingType?.Name || acc.PurposeOUse?.Name || '-'),
        status: acc.Status === 1 ? 'مركب' : (acc.Status === 2 ? 'مغلق' : (acc.IsActivated ? 'مركب' : 'مركب')),
        isChargeStop: Boolean(acc.BlockReason),
        blockReason: acc.BlockReason || '',
        minCharge: Number(tariffType.MinimumCharge ?? 20),
        maxCharge: Number(tariffType.MaximumCharge ?? 10000),
        initialBalance: Number(acc.InitialBalance ?? 0),
        cleaningFees: Number(acc.CleaningFees ?? 0)
    };
}

function flattenCustomersItems(rawItems = []) {
    const out = [];
    for (const c of rawItems) {
        const accounts = Array.isArray(c.Accounts) && c.Accounts.length > 0 ? c.Accounts : [null];
        for (const acc of accounts) {
            if (!acc) continue;
            out.push(normalizeMaasaraCustomer(c, acc));
        }
    }
    return out;
}

function getMaasaraSyncStatus() {
    ensureCustomersCacheLoaded();
    return {
        syncing: _customersCache.syncing,
        count: _customersCache.items.length,
        totalServerItems: _customersCache.totalServerItems,
        syncedPages: _customersCache.syncedPages,
        totalPages: _customersCache.totalPages,
        syncedAt: _customersCache.syncedAt
    };
}

function startMaasaraCustomersSync(force = false) {
    ensureCustomersCacheLoaded();
    if (_customersCache.syncing) return getMaasaraSyncStatus();
    if (!force && _customersCache.syncedAt && _customersCache.items.length > 0 && _customersCache.items.length >= (_customersCache.totalServerItems || 0)) {
        const ageMs = Date.now() - new Date(_customersCache.syncedAt).getTime();
        if (ageMs < 6 * 60 * 60 * 1000) {
            return getMaasaraSyncStatus();
        }
    }

    _customersCache.syncing = true;
    _customersCache.syncedPages = 0;

    (async () => {
        try {
            const pageSize = 200;
            const first = await maasaraApi('POST', '/Contract/GetAllCustomers', {
                Page: 1,
                Sort: '',
                ItemsPerPage: String(pageSize)
            }, { timeoutMs: 30000 });

            if (!first.ok || !first.data) {
                console.warn('[Maasara Sync] Page 1 failed:', first.message);
                return;
            }

            const totalItems = Number(first.data.ItemsCount || 0);
            const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
            _customersCache.totalServerItems = totalItems;
            _customersCache.totalPages = totalPages;

            const mergedMap = new Map();
            const ingest = (items) => {
                for (const norm of flattenCustomersItems(items)) {
                    mergedMap.set(norm.id, norm);
                }
            };
            ingest(first.data.Items || []);
            _customersCache.syncedPages = 1;
            _customersCache.items = Array.from(mergedMap.values());
            rebuildCustomersIndex();

            const pages = [];
            for (let p = 2; p <= totalPages; p++) pages.push(p);
            const concurrency = 3;
            let cursor = 0;

            const worker = async () => {
                while (cursor < pages.length) {
                    const p = pages[cursor++];
                    try {
                        const r = await maasaraApi('POST', '/Contract/GetAllCustomers', {
                            Page: p,
                            Sort: '',
                            ItemsPerPage: String(pageSize)
                        }, { timeoutMs: 35000 });
                        if (r.ok && r.data && Array.isArray(r.data.Items)) {
                            ingest(r.data.Items);
                            _customersCache.syncedPages++;
                            if (_customersCache.syncedPages % 5 === 0) {
                                _customersCache.items = Array.from(mergedMap.values());
                                rebuildCustomersIndex();
                                flushCustomersCache();
                            }
                        }
                    } catch (e) {
                        console.warn(`[Maasara Sync] Page ${p} error:`, e.message);
                    }
                }
            };

            await Promise.all(Array.from({ length: Math.min(concurrency, pages.length || 1) }, worker));
            _customersCache.items = Array.from(mergedMap.values());
            _customersCache.syncedAt = new Date().toISOString();
            rebuildCustomersIndex();
            flushCustomersCache();
            console.log(`[Maasara Sync] Completed: ${_customersCache.items.length}/${totalItems} accounts cached.`);
        } catch (err) {
            console.warn('[Maasara Sync] Background sync error:', err.message);
        } finally {
            _customersCache.syncing = false;
        }
    })();

    return getMaasaraSyncStatus();
}

function mergeIntoCache(items) {
    ensureCustomersCacheLoaded();
    if (!Array.isArray(items) || items.length === 0) return;
    let added = false;
    for (const it of items) {
        if (!it || !it.id) continue;
        if (!_customersCache.byAccountId.has(String(it.maasaraAccountId || ''))) {
            _customersCache.items.push(it);
            added = true;
        } else {
            const idx = _customersCache.items.findIndex(x => x.id === it.id);
            if (idx >= 0) _customersCache.items[idx] = { ..._customersCache.items[idx], ...it };
        }
    }
    rebuildCustomersIndex();
    if (added) flushCustomersCache();
}

async function searchMaasaraCustomersLive({ filter = {}, searchTerm = '', page = 1, pageSize = 10 } = {}) {
    ensureCustomersCacheLoaded();
    const q = String(
        searchTerm ||
        filter.meterNumber ||
        filter.customerCode ||
        filter.customerName ||
        filter.contractNumber ||
        filter.accountRefrence ||
        ''
    ).trim();

    const matchesLocal = (c) => {
        if (searchTerm) {
            const s = String(searchTerm).toLowerCase();
            const unpadded = s.replace(/^0+/, '');
            const hit =
                String(c.code || '').toLowerCase().includes(s) ||
                (unpadded && String(c.code || '').toLowerCase().includes(unpadded)) ||
                String(c.name || '').toLowerCase().includes(s) ||
                String(c.meterNumber || '').toLowerCase().includes(s) ||
                String(c.nationalId || '').toLowerCase().includes(s) ||
                String(c.contractNumber || '').toLowerCase().includes(s) ||
                String(c.accountRefrence || '').toLowerCase().includes(s);
            if (!hit) return false;
        }
        if (filter.meterNumber && !String(c.meterNumber || '').includes(filter.meterNumber)) return false;
        if (filter.customerName && !String(c.name || '').includes(filter.customerName)) return false;
        if (filter.customerCode) {
            const fc = String(filter.customerCode).trim();
            const fcu = fc.replace(/^0+/, '');
            if (!String(c.code || '').includes(fc) && !(fcu && String(c.code || '').includes(fcu))) return false;
        }
        if (filter.identityNumber && !String(c.nationalId || '').includes(filter.identityNumber)) return false;
        if (filter.contractNumber && !String(c.contractNumber || '').includes(filter.contractNumber)) return false;
        if (filter.accountRefrence && !String(c.accountRefrence || '').includes(filter.accountRefrence)) return false;
        return true;
    };

    const cachedMatches = _customersCache.items.filter(matchesLocal);
    if (cachedMatches.length > 0 || (!q && _customersCache.items.length > 0)) {
        const start = (Math.max(1, Number(page)) - 1) * Number(pageSize || 10);
        return {
            success: true,
            sourceSystem: 'maasara',
            total: cachedMatches.length,
            items: cachedMatches.slice(start, start + Number(pageSize || 10)),
            page: Number(page || 1),
            pageSize: Number(pageSize || 10)
        };
    }

    // Live query against Maasara server
    const live = await maasaraApi('POST', '/Contract/GetAllCustomers', {
        Page: Number(page || 1),
        Sort: '',
        ItemsPerPage: String(pageSize || 10),
        ...(q ? { SearchQuery: q } : {})
    }, { timeoutMs: 18000 });

    if (live.ok && live.data) {
        const flattened = flattenCustomersItems(live.data.Items || []);
        mergeIntoCache(flattened);
        const filtered = flattened.filter(matchesLocal);
        return {
            success: true,
            sourceSystem: 'maasara',
            total: Number(live.data.ItemsCount || filtered.length),
            items: filtered.length > 0 ? filtered : flattened,
            page: Number(page || 1),
            pageSize: Number(pageSize || 10)
        };
    }

    // Fallback for cross-department Maasara meters (GetAllCustomers filters to user's primary dept only)
    if (q) {
        const serialRes = await maasaraApi('GET', `/Customer/GetLastChargeTransactionByMeterSerial/${encodeURIComponent(q)}`, null, { timeoutMs: 10000 }).catch(() => null);
        const acc = serialRes?.ok ? (serialRes.data?.account || serialRes.data?.Account) : null;
        if (acc && acc.Id) {
            const norm = normalizeMaasaraCustomer(acc.Customer || {}, acc);
            mergeIntoCache([norm]);
            return {
                success: true,
                sourceSystem: 'maasara',
                total: 1,
                items: [norm],
                page: 1,
                pageSize: Number(pageSize || 10)
            };
        }
        if (q.includes('/')) {
            const refRes = await maasaraApi('GET', `/Customer/GetCustomerByRefferenceAddress/${encodeURIComponent(q)}`, null, { timeoutMs: 10000 }).catch(() => null);
            const rAcc = refRes?.ok ? (refRes.data?.Account || refRes.data) : null;
            if (rAcc && rAcc.Id) {
                const norm = normalizeMaasaraCustomer(rAcc.Customer || {}, rAcc);
                mergeIntoCache([norm]);
                return {
                    success: true,
                    sourceSystem: 'maasara',
                    total: 1,
                    items: [norm],
                    page: 1,
                    pageSize: Number(pageSize || 10)
                };
            }
        }
    }

    return { success: false, sourceSystem: 'maasara', total: 0, items: [], page: Number(page || 1), pageSize: Number(pageSize || 10) };
}

async function resolveMaasaraAccountId(idOrTerm) {
    const raw = String(idOrTerm || '').trim();
    if (!raw) return null;
    if (isMaasaraId(raw)) {
        const acc = extractMaasaraAccountId(raw);
        if (acc) return acc;
    }

    const cachedMatch = findCachedMaasaraMatch(raw);
    if (cachedMatch && cachedMatch.maasaraAccountId) {
        return String(cachedMatch.maasaraAccountId);
    }

    const searchRes = await searchMaasaraCustomersLive({ searchTerm: raw, page: 1, pageSize: 10 });
    const unpadded = raw.replace(/^0+/, '');
    const exact = (searchRes.items || []).find(it =>
        String(it.meterNumber || '').trim() === raw ||
        (unpadded && String(it.meterNumber || '').trim().replace(/^0+/, '') === unpadded) ||
        String(it.code || '').trim() === raw ||
        String(it.maasaraAccountId || '').trim() === raw ||
        (unpadded && String(it.code || '').trim().replace(/^0+/, '') === unpadded)
    ) || searchRes.items?.[0];

    if (exact?.maasaraAccountId) return String(exact.maasaraAccountId);

    // Direct cross-department meter serial lookup
    const serialRes = await maasaraApi('GET', `/Customer/GetLastChargeTransactionByMeterSerial/${encodeURIComponent(raw)}`, null, { timeoutMs: 10000 }).catch(() => null);
    const acc = serialRes?.ok ? (serialRes.data?.account || serialRes.data?.Account) : null;
    if (acc && acc.Id) {
        const norm = normalizeMaasaraCustomer(acc.Customer || {}, acc);
        mergeIntoCache([norm]);
        return String(acc.Id);
    }

    return null;
}

function mapMaasaraDebitsToUnified(rawAcc = {}, customerNorm = {}, payLogs = []) {
    const rawList = [
        ...(Array.isArray(rawAcc.AccountDebits) ? rawAcc.AccountDebits : []),
        ...(Array.isArray(rawAcc.Debits) ? rawAcc.Debits : [])
    ];
    const logsByDebit = new Map();
    if (Array.isArray(payLogs)) {
        for (const lg of payLogs) {
            const did = lg.DebitId ?? lg.debitId;
            if (!did) continue;
            if (!logsByDebit.has(did)) logsByDebit.set(did, []);
            logsByDebit.get(did).push(lg);
        }
    }

    const seen = new Set();
    const mapped = [];
    for (const d of rawList) {
        const dId = d.Id;
        if (dId && seen.has(dId)) continue;
        if (dId) seen.add(dId);

        const totalWithInt = Number(d.TotalAmountWithInterest ?? d.TotalAmount ?? 0);
        const rem = Number(d.RemainingAmount ?? 0);
        const paid = Number(Math.max(0, totalWithInt - rem).toFixed(2));
        const remInst = Math.max(0, Number(d.NumberOfInstallments ?? 0));
        const instVal = Number(d.InstallmentValue || 0);

        const dLogs = (dId && logsByDebit.get(dId)) ? [...logsByDebit.get(dId)].sort((a, b) => new Date(a.CreationTime || 0) - new Date(b.CreationTime || 0)) : [];
        const logTotalInst = dLogs.length > 0 ? Number(dLogs[0].PreviousNumberOfInstallment || 0) : 0;
        const estTotalInst = instVal > 0 ? Math.round(totalWithInt / instVal) : 0;
        const totalInst = Math.max(remInst, logTotalInst || estTotalInst || 1);
        const paidInst = Math.max(0, totalInst - remInst);

        const baseDate = new Date(d.DebitDate || d.NextInstallmentDate || Date.now());
        const installments = Array.from({ length: totalInst }, (_, idx) => {
            const seq = idx + 1;
            const dueD = new Date(baseDate.getTime());
            dueD.setMonth(dueD.getMonth() + idx);
            const isPaid = rem <= 0 || seq <= paidInst;
            return {
                seq,
                dueDate: dueD.toISOString().split('T')[0],
                amount: instVal > 0 ? instVal : Number((totalWithInt / totalInst).toFixed(2)),
                paidAmount: isPaid ? (instVal > 0 ? instVal : Number((totalWithInt / totalInst).toFixed(2))) : 0,
                status: isPaid ? 'مسدد' : (seq === paidInst + 1 ? 'مستحق' : 'قادم'),
                payDate: isPaid ? (d.LastPaidDate ? String(d.LastPaidDate).split('T')[0] : null) : null
            };
        });

        mapped.push({
            id: `MAASARA-DEBT-${dId}`,
            maasaraDebitId: dId,
            maasaraAccountId: d.AccountId || rawAcc.Id || customerNorm.maasaraAccountId,
            sourceSystem: 'maasara',
            startDate: d.DebitDate || d.NextInstallmentDate || new Date().toISOString(),
            totalDebtAmount: totalWithInt,
            debtAmount: Number(d.TotalAmount ?? totalWithInt),
            interestTypeName: d.DebitType?.BenefitPercentage ? `${d.DebitType.BenefitPercentage}%` : 'بدون فائدة',
            installmentsCount: totalInst,
            paidInstallmentsCount: paidInst,
            remainingInstallments: remInst,
            installments,
            paidAmount: paid,
            remainingAmount: rem,
            installmentAmount: instVal,
            nextDueDate: d.NextInstallmentDate || null,
            lastPaidDate: d.LastPaidDate || null,
            receiptNumber: String(d.Id || ''),
            createdUser: d.User?.UserName || 'نظام المعصرة',
            createdDate: d.DebitDate || '',
            isComplete: rem <= 0 || d.Status === 1,
            isAdjust: false,
            debtTypeName: String(d.DebitType?.Name || 'مديونية').trim(),
            notes: d.Notes || ''
        });
    }
    return mapped;
}

async function getMaasaraCustomerFull(idOrTerm, options = {}) {
    const accId = await resolveMaasaraAccountId(idOrTerm);
    if (!accId) {
        return { success: false, message: 'لم يتم العثور على المشترك في منظومة المعصرة' };
    }

    const cacheKey = String(accId);
    const force = Boolean(options && options.force);
    const cached = !force ? _fullCustomerCache.get(cacheKey) : null;
    if (cached && (Date.now() - cached.ts) < MAASARA_DATA_CACHE_TTL_MS) {
        return cached.value;
    }
    if (!force && _fullCustomerInFlight.has(cacheKey)) {
        return _fullCustomerInFlight.get(cacheKey);
    }

    const task = (async () => {
        const cachedSummary = findCachedMaasaraMatch(accId);
        const cachedCode = cachedSummary?.code || '';
        const yr = new Date().getFullYear();

        const [byDebit, lastTx, byAcc, preInfoRes] = await Promise.all([
            maasaraApi('GET', `/Customer/GetCustomerByDebitId/${accId}`),
            maasaraApi('GET', `/Customer/GetLastChargeTransaction/${accId}`),
            maasaraApi('GET', `/Search/GetCustomerDataByAccountId/${accId}`),
            cachedCode ? fetchMaasaraCustomerInfoRaw(cachedCode, yr).catch(() => null) : Promise.resolve(null)
        ]);

        const baseResult = (byDebit.ok && byDebit.data) ? byDebit.data : ((byAcc.ok && byAcc.data) ? byAcc.data : null);
        if (!baseResult) {
            return { success: false, message: byDebit.message || 'تعذر جلب بيانات مشترك المعصرة' };
        }

        const acc = (Array.isArray(baseResult.Accounts) && baseResult.Accounts[0]) || {};
        const detailAcc = (byAcc.ok && byAcc.data?.Accounts?.[0]) || {};
        const mergedAcc = {
            ...detailAcc,
            ...acc,
            Meter: { ...(detailAcc.Meter || {}), ...(acc.Meter || {}), MeterType: { ...(detailAcc.Meter?.MeterType || {}), ...(acc.Meter?.MeterType || {}) } },
            Tariff: acc.Tariff || detailAcc.Tariff,
            OrganizationStructure: acc.OrganizationStructure || detailAcc.OrganizationStructure
        };

        const customer = normalizeMaasaraCustomer(baseResult, mergedAcc);

        let infoRes = preInfoRes;
        if ((!infoRes || !infoRes.ok || !infoRes.data) && customer.code && customer.code !== cachedCode) {
            infoRes = await fetchMaasaraCustomerInfoRaw(customer.code, yr).catch(() => null);
        }
        const infoData = (infoRes && infoRes.ok && infoRes.data) ? infoRes.data : null;

        const ltData = lastTx.ok ? (lastTx.data || {}) : {};
        const tx = ltData.latestTransaction || null;
        if (tx) {
            const txSeq = Number(tx.OrderSequence || customer.chargeSequence || 1);
            customer.chargeSequence = Math.max(customer.chargeSequence, txSeq);
            customer.lastChargeDate = tx.TransactionDate || customer.lastChargeDate;
            customer.lastChargeAmount = Number(tx.TotalAmount ?? 0);
            customer.lastNetAmount = Number(tx.NetAmount ?? 0);
        }

        const sysSeq = Number(ltData.OrderSequenceOnSystem || customer.chargeSequence || 1);
        const meterSeq = Number(ltData.OrderSequenceOnMeter || tx?.OrderSequence || sysSeq);
        customer.chargeSequence = sysSeq;
        customer.meterChargeSequence = meterSeq;
        customer.sequenceOnMeter = meterSeq;
        customer.chargeSequenceOnMeter = meterSeq;

        // Compute exact total system & meter charges from server totals or valid MeterTransActions
        const rawTxs = Array.isArray(infoData?.MeterTransActions) ? infoData.MeterTransActions : [];
        const validTxs = rawTxs.filter(t => !/ملغ/i.test(String(t.OrderStatus || '')));
        const computedSysSum = Number(validTxs.reduce((s, t) => s + Number(t.TotalAmount ?? t.CachValue ?? 0), 0).toFixed(2));
        const computedMeterSum = Number(validTxs.filter(t => t.IsWrittenOnCard !== false).reduce((s, t) => s + Number(t.TotalAmount ?? t.CachValue ?? 0), 0).toFixed(2));

        const srvSysTotal = Number(ltData.TotalAmountOnSystem || 0);
        const srvMeterTotal = Number(ltData.TotalAmountOnMeter ?? infoData?.TotalAmountOnMeter ?? 0);
        const totalSysCharges = srvSysTotal > 0 ? srvSysTotal : (computedSysSum > 0 ? computedSysSum : Number(customer.totalRechargeAmount || 0));
        const totalMeterCharges = srvMeterTotal > 0 ? srvMeterTotal : (computedMeterSum > 0 ? computedMeterSum : totalSysCharges);

        customer.totalRechargeAmount = totalSysCharges;
        customer.totalSystemCharges = totalSysCharges;
        customer.totalMeterRechargeAmount = totalMeterCharges;
        customer.totalMeterCharges = totalMeterCharges;
        customer.totalRechargeAmountOnMeter = totalMeterCharges;

        if (ltData.MeterBalance != null && Number(ltData.MeterBalance) > 0) {
            customer.currentBalance = Number(ltData.MeterBalance);
        } else if (infoData?.remainingBalance != null) {
            customer.currentBalance = Number(infoData.remainingBalance);
        }

        const latestReading = Array.isArray(infoData?.MeterReadings) && infoData.MeterReadings[0] ? infoData.MeterReadings[0] : null;
        customer.lastReadDate = latestReading?.MeterDate || latestReading?.CreationTime || ltData.CurrentMeterTimeStamp || mergedAcc.LastRechargeDate || mergedAcc.FirstReadDate || customer.lastReadDate || '';

        const detailedDebts = mapMaasaraDebitsToUnified(acc, customer);
        const totalRemainingDebts = detailedDebts.reduce((s, d) => s + (Number(d.remainingAmount) || 0), 0);
        const monthlyInstallment = detailedDebts
            .filter(d => !d.isComplete && d.remainingAmount > 0)
            .reduce((s, d) => s + (Number(d.installmentAmount) || 0), 0);

        const feesList = Array.isArray(ltData.AccountFees) ? ltData.AccountFees : [];
        const totalFees = feesList.reduce((s, f) => s + (Number(f.Amount) || 0), 0);
        const advRem = Number(acc.AdvancePayment?.RemainingAmount ?? ltData.AdvancePayment?.RemainingAmount ?? infoData?.AdvancePayment?.RemainingAmount ?? 0);

        const financials = {
            debts: Number(totalRemainingDebts.toFixed(2)),
            monthlyInstallment: Number(monthlyInstallment.toFixed(2)),
            fees: Number(totalFees.toFixed(2)),
            credits: advRem,
            advancePaymentRemaining: advRem,
            abuses: Array.isArray(acc.AccountTampers) ? acc.AccountTampers.filter(t => !t.RemoveDate).length : 0,
            minCharge: Number(ltData.MinimumCharge ?? customer.minCharge ?? 20),
            maxCharge: Number(customer.maxCharge ?? 10000),
            cardPrice: Number(customer.cardPrice ?? 30),
            detailedDebts
        };

        try {
            const uc = require('./unifiedCardClient');
            if (typeof uc.applySequenceOverride === 'function') uc.applySequenceOverride(customer);
        } catch (_) {}

        mergeIntoCache([customer]);
        const result = {
            success: true,
            live: true,
            sourceSystem: 'maasara',
            customer,
            data: customer,
            financials,
            rawAccount: mergedAcc,
            lastChargeResult: ltData || null,
            rawCustomerInfo: infoData || null
        };
        _fullCustomerCache.set(cacheKey, { ts: Date.now(), value: result });
        return result;
    })();

    _fullCustomerInFlight.set(cacheKey, task);
    try {
        return await task;
    } finally {
        _fullCustomerInFlight.delete(cacheKey);
    }
}

async function getMaasaraMeterMovements(idOrTerm) {
    const full = await getMaasaraCustomerFull(idOrTerm);
    if (!full.success) return full;

    const accId = full.customer.maasaraAccountId;
    const cached = _movementsCache.get(String(accId));
    if (cached && (Date.now() - cached.ts) < MAASARA_DATA_CACHE_TTL_MS) {
        return cached.value;
    }
    const logsRes = await maasaraApi('GET', `/Customer/GetAllAccountOperationLogByAccountId/${accId}`);
    const logs = logsRes.ok && Array.isArray(logsRes.data) ? logsRes.data : [];

    const moves = logs.map((op, idx) => {
        const enumVal = Number(op.AccountOperationLogEnum || 0);
        const amt = Number(op.Amount || 0);
        const isCharging = enumVal === 2 || amt > 0;
        return {
            id: op.Id || (idx + 1),
            meterNumber: op.Meter?.SerialNumber || full.customer.meterNumber,
            changeType: MAASARA_OPERATION_LOG_MAP[enumVal] || `عملية رقم ${enumVal}`,
            chargeValue: amt.toFixed(2),
            netCharge: amt,
            price: amt,
            fees: 0,
            debit: 0,
            credit: 0,
            recieptNumber: op.ReceiptNumber ? String(op.ReceiptNumber) : String(op.OrderId || op.Id || (idx + 1)),
            moveDate: op.OperationDate || op.CreationTime || '',
            rechargeCenterCode: op.OrganizationStructure?.Name || full.customer.publicAdministrationName || 'بنى مزار شرق',
            changerName: op.User?.UserName || op.CreatedBy?.UserName || 'موظف المعصرة',
            status: 'ناجح',
            isCharging,
            isNewCharge: enumVal === 5,
            debtsRemaining: full.financials.debts
        };
    });

    if (full.lastChargeResult?.latestTransaction && moves.length === 0) {
        const tx = full.lastChargeResult.latestTransaction;
        moves.push({
            id: tx.Id || 1,
            meterNumber: full.customer.meterNumber,
            changeType: 'آخر عملية شحن',
            chargeValue: Number(tx.TotalAmount || 0).toFixed(2),
            netCharge: Number(tx.NetAmount || tx.TotalAmount || 0),
            price: Number(tx.TotalAmount || 0),
            fees: Number(tx.FeesAmount || 0),
            debit: Number(tx.DebitAmount || 0),
            credit: Number(tx.AdvancePaymentValue || 0),
            recieptNumber: String(tx.OrderSequence || tx.Id || '1'),
            moveDate: tx.TransactionDate || '',
            rechargeCenterCode: tx.PointOfSale?.Name || full.customer.publicAdministrationName,
            changerName: tx.User?.UserName || 'موظف المعصرة',
            status: 'ناجح',
            isCharging: true,
            isNewCharge: false,
            debtsRemaining: full.financials.debts
        });
    }

    const totalAmt = moves.reduce((s, m) => s + Number(m.chargeValue || 0), 0);
    const movResult = {
        success: true,
        live: true,
        sourceSystem: 'maasara',
        data: {
            id: full.customer.id,
            maasaraAccountId: accId,
            sourceSystem: 'maasara',
            name: full.customer.name,
            code: full.customer.code,
            nationalId: full.customer.nationalId || '-',
            address: full.customer.address || '-',
            oldCode: '-',
            codeNumber: full.customer.meterNumber,
            meterNumber: full.customer.meterNumber,
            meterCompanyName: 'المعصرة',
            meterModel: full.customer.meterTypeName,
            customerTypeName: full.customer.customerTypeName,
            placeDescription: full.customer.placeDescription,
            sectorName: full.customer.sectorName,
            publicAdministrationName: full.customer.publicAdministrationName,
            subAdministrationName: full.customer.subAdministrationName,
            activityName: full.customer.activityName,
            totalCharges: Number(full.customer.totalRechargeAmount || totalAmt.toFixed(2)),
            totalSystemCharges: Number(full.customer.totalRechargeAmount || totalAmt.toFixed(2)),
            totalRechargeAmountOnMeter: Number(full.customer.totalMeterRechargeAmount || totalAmt.toFixed(2)),
            totalMeterRechargeAmount: Number(full.customer.totalMeterRechargeAmount || totalAmt.toFixed(2)),
            remainingDebts: full.financials.debts,
            accountNumberCustomer: full.customer.accountRefrence || '-',
            accountNumberCustomerFormatted: full.customer.accountRefrence || '-',
            meterMoves: moves
        }
    };
    _movementsCache.set(String(accId), { ts: Date.now(), value: movResult });
    return movResult;
}

async function getMaasaraDebts(idOrTerm) {
    const full = await getMaasaraCustomerFull(idOrTerm);
    if (!full.success) {
        return { success: false, message: full.message, data: { debts: [] } };
    }
    const accId = full.customer.maasaraAccountId;
    const cached = _debtsCache.get(String(accId));
    if (cached && (Date.now() - cached.ts) < MAASARA_DATA_CACHE_TTL_MS) {
        return cached.value;
    }
    const payLogRes = await maasaraApi('GET', `/Debit/GetPayDebitLogByAccountId/${accId}`);
    const payLogs = payLogRes.ok && Array.isArray(payLogRes.data) ? payLogRes.data : [];
    const enrichedDebts = mapMaasaraDebitsToUnified(full.rawAccount || {}, full.customer, payLogs);
    const out = {
        success: true,
        live: true,
        sourceSystem: 'maasara',
        customer: full.customer,
        data: {
            debts: enrichedDebts.length > 0 ? enrichedDebts : full.financials.detailedDebts,
            payLogs
        }
    };
    _debtsCache.set(String(accId), { ts: Date.now(), value: out });
    return out;
}

async function getMaasaraDebtTypes() {
    const res = await maasaraApi('GET', '/Debit/GetAllDebitTypes');
    if (res.ok && Array.isArray(res.data)) {
        return {
            success: true,
            sourceSystem: 'maasara',
            types: res.data.map(t => ({
                id: t.Id,
                code: t.Code,
                name: String(t.Name || '').trim(),
                maxMonths: t.MaxMonths,
                benefitPercentage: t.BenefitPercentage,
                debitTypeEnum: t.DebitTypeEnum
            }))
        };
    }
    return { success: false, types: [] };
}

async function payMaasaraDebt({ debitId, paidAmt, debitPayType = 1, advancePaymentType = 0, noOfInstallments = 1 }) {
    invalidateMaasaraAccountCache(null);
    const cleanId = extractMaasaraAccountId(debitId);
    if (!cleanId) return { success: false, message: 'معرف مديونية المعصرة غير صالح' };
    const qs = new URLSearchParams({
        debitId: String(cleanId),
        debitPayType: String(debitPayType || 1),
        advancePaymentType: String(advancePaymentType || 0),
        paidAmt: String(Number(paidAmt || 0)),
        noOfInstallments: String(noOfInstallments || 1)
    }).toString();
    const res = await maasaraApi('GET', `/Debit/PayAccountDebit/?${qs}`);
    return {
        success: Boolean(res.ok),
        sourceSystem: 'maasara',
        message: res.ok ? 'تم تحصيل وسداد المديونية بنجاح في منظومة المعصرة' : (res.message || 'تعذر سداد المديونية'),
        data: res.data
    };
}

async function delayMaasaraDebt({ debitId, numberOfDelayInMonths = 1, notes = '' }) {
    invalidateMaasaraAccountCache(null);
    const cleanId = extractMaasaraAccountId(debitId);
    if (!cleanId) return { success: false, message: 'معرف مديونية المعصرة غير صالح' };
    const res = await maasaraApi('POST', '/Debit/DelayAccountDebit', {
        DebitId: Number(cleanId),
        NumberOfDelayInMonths: Number(numberOfDelayInMonths || 1),
        Notes: notes || ''
    });
    return {
        success: Boolean(res.ok),
        sourceSystem: 'maasara',
        message: res.ok ? 'تم تأجيل المديونية بنجاح في منظومة المعصرة' : (res.message || 'تعذر تأجيل المديونية'),
        data: res.data
    };
}

async function getMaasaraUcsToken() {
    const res = await maasaraApi('GET', '/Search/GetUcsToken/200');
    const tok = res.data?.ResultDic?.token || res.raw?.Result?.ResultDic?.token;
    if (!tok) {
        throw new Error(res.message || 'تعذر الحصول على رمز UnifiedCardService من منظومة المعصرة');
    }
    return tok;
}

async function detectMaasaraCardViaUcs({ expectedType = null } = {}) {
    const token = await getMaasaraUcsToken();
    return await new Promise((resolve) => {
        let ws = null;
        let settled = false;
        const done = (obj) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { ws && ws.close(); } catch (_) {}
            resolve(obj);
        };
        const timer = setTimeout(() => {
            done({ success: false, live: true, status: 'timeout', message: 'انتهت مهلة فحص كارت المعصرة على القارئ.' });
        }, 15000);
        try {
            ws = new WebSocket(WS_URL);
        } catch (_) {
            return done({ success: false, live: true, status: 'no_reader', message: 'خدمة قارئ الكروت (UCS 5001) غير متاحة.' });
        }
        ws.onopen = () => ws.send(JSON.stringify({ token, service: 'cards', event: 'detect' }));
        ws.onmessage = (evt) => {
            try {
                const msg = JSON.parse(evt.data);
                if (msg.event === 'error' || msg.status === 'error' || msg.error) {
                    const err = msg.error || {};
                    const code = Number(err.code);
                    if (code === 5002 || code === 5004 || code === 5005 || code === 5104 || msg.status === 'no_card') {
                        return done({ success: false, live: true, status: 'no_card', message: 'يرجى وضع الكارت على القارئ أولاً.' });
                    }
                    return done({ success: false, live: true, status: 'ucs_error', message: err.message || 'خطأ من قارئ الكروت أثناء فحص الشريحة' });
                }
                if (msg.event === 'detect') {
                    const d = msg.detect || msg;
                    const vendorId = Number(d.vendor_id || 5);
                    const generationType = String(d.generation_type || 'g1').toLowerCase();
                    const cardType = String(d.card_type || 'unknown').toLowerCase();
                    if (expectedType === 'client' && cardType === 'control') {
                        return done({ success: false, live: true, status: 'wrong_card_type', message: 'الكارت الموجود بالقارئ هو كارت تحكم وليس كارت مشترك.' });
                    }
                    if (expectedType === 'control' && cardType === 'client') {
                        return done({ success: false, live: true, status: 'wrong_card', message: 'الكارت الموجود بالقارئ هو كارت مشترك وليس كارت تحكم.' });
                    }
                    return done({ success: true, token, vendorId, generationType, cardType, detectStatus: d.status || '' });
                }
            } catch (e) {
                done({ success: false, live: true, status: 'error', message: e.message });
            }
        };
        ws.onerror = () => done({ success: false, live: true, status: 'no_reader', message: 'تعذر الاتصال بقارئ الكروت (UCS 5001).' });
    });
}

async function readMaasaraCardViaUcs({ expectedType = null, allowEmpty = false } = {}) {
    const token = await getMaasaraUcsToken();
    const hw = await new Promise((resolve) => {
        let ws = null;
        let settled = false;
        let vendorId = 5;
        let generationType = 'g1';
        let cardType = 'client';

        const done = (obj) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { ws && ws.close(); } catch (_) {}
            resolve(obj);
        };

        const timer = setTimeout(() => {
            done({ success: false, status: 'timeout', message: 'انتهت مهلة قراءة كارت المعصرة من القارئ.' });
        }, 20000);

        try {
            ws = new WebSocket(WS_URL);
        } catch (_) {
            return done({ success: false, status: 'no_reader', message: 'خدمة قارئ الكروت (UCS 5001) غير متاحة.' });
        }

        ws.onopen = () => {
            ws.send(JSON.stringify({ token, service: 'cards', event: 'detect' }));
        };

        ws.onmessage = (evt) => {
            try {
                const msg = JSON.parse(evt.data);
                if (msg.event === 'error' || msg.status === 'error' || msg.error) {
                    const err = msg.error || {};
                    const code = Number(err.code);
                    const apiCode = Number(err.api_code);
                    if (code === 5002 || code === 5004 || code === 5005 || msg.status === 'no_card') {
                        return done({ success: false, status: 'no_card', message: 'يرجى وضع الكارت على القارئ.' });
                    }
                    if (code === 5104 && apiCode === 4022 && allowEmpty) {
                        return done({ success: true, emptyCard: true, vendorId, generationType, cardType, meterPayload: '' });
                    }
                    return done({
                        success: false,
                        status: (code === 5104 && apiCode === 4022) ? 'empty_card' : 'ucs_error',
                        message: (code === 5104 && apiCode === 4022) ? 'الكارت ممسوح / فارغ' : (err.message || 'خطأ من قارئ الكروت')
                    });
                }

                if (msg.event === 'detect') {
                    const d = msg.detect || msg;
                    vendorId = Number(d.vendor_id || 5);
                    generationType = d.generation_type || 'g1';
                    cardType = d.card_type || 'client';

                    if (expectedType === 'client' && cardType === 'control') {
                        return done({ success: false, status: 'wrong_card_type', isControlCard: true, message: 'الكارت الموجود بالقارئ هو كارت تحكم وليس كارت مشترك.' });
                    }
                    if (expectedType === 'control' && cardType === 'client') {
                        return done({ success: false, status: 'wrong_card', message: 'الكارت الموجود بالقارئ هو كارت مشترك وليس كارت تحكم.' });
                    }

                    ws.send(JSON.stringify({
                        token,
                        service: 'cards',
                        event: 'read',
                        read: { driver_payload: '' }
                    }));
                } else if (msg.event === 'read') {
                    const opUuid = msg.read?.operation_uuid || msg.operation_uuid || '';
                    if (!opUuid) {
                        return done({ success: false, status: 'read_empty', message: 'لم يتم استلام معرف القراءة من القارئ.' });
                    }
                    done({ success: true, operationUid: opUuid, vendorId, generationType, cardType });
                }
            } catch (e) {
                done({ success: false, status: 'error', message: e.message });
            }
        };

        ws.onerror = () => {
            done({ success: false, status: 'no_reader', message: 'تعذر الاتصال بقارئ الكروت (UCS 5001).' });
        };
    });

    if (!hw.success) return hw;
    if (hw.emptyCard) return hw;

    const cmsRes = await maasaraApi('GET', `/Search/ReadCard/${encodeURIComponent(hw.operationUid)}`);
    const dic = cmsRes.data?.ResultDic || cmsRes.raw?.Result?.ResultDic || {};
    const meterPayload = dic.meter_payload || '';
    const cardUuid = dic.card_uuid || '';
    if (!meterPayload) {
        return {
            success: false,
            status: 'cms_read_failed',
            vendorId: hw.vendorId,
            generationType: hw.generationType,
            message: cmsRes.message || 'تعذر استرجاع بيانات الشريحة من خادم المعصرة'
        };
    }

    return {
        success: true,
        operationUid: hw.operationUid,
        cardUuid,
        meterPayload,
        vendorId: hw.vendorId,
        generationType: hw.generationType,
        cardType: hw.cardType
    };
}

async function clearMaasaraCardViaUcs(tokenInput = null) {
    const token = tokenInput || await getMaasaraUcsToken();
    const readRes = await new Promise((resolve) => {
        let ws = null;
        let settled = false;
        const done = (obj) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { ws && ws.close(); } catch (_) {}
            resolve(obj);
        };
        const timer = setTimeout(() => done({ success: false, message: 'انتهت مهلة قراءة الكارت قبل المسح (المعصرة).' }), 20000);
        try { ws = new WebSocket(WS_URL); } catch (_) { return done({ success: false, message: 'خدمة قارئ الكروت (UCS 5001) غير متاحة.' }); }
        ws.onopen = () => ws.send(JSON.stringify({ token, service: 'cards', event: 'read', read: { driver_payload: '' } }));
        ws.onmessage = (evt) => {
            try {
                const msg = JSON.parse(evt.data);
                if (msg.event === 'error' || msg.status === 'error' || msg.error) {
                    const errMsg = String(msg.error?.message || msg.message || '');
                    const code = Number(msg.error?.code);
                    const apiCode = Number(msg.error?.api_code);
                    if (/card is not active/i.test(errMsg) || (code === 5104 && apiCode === 4022)) {
                        return done({ success: true, alreadyCleared: true });
                    }
                    return done({ success: false, message: errMsg || 'تعذر قراءة الكارت للمسح' });
                }
                if (msg.event === 'read') {
                    const opUid = msg.read?.operation_uuid || msg.operation_uuid || '';
                    if (!opUid) return done({ success: false, message: 'لم يتم استلام معرف القراءة للمسح.' });
                    return done({ success: true, operationUid: opUid });
                }
            } catch (e) {
                done({ success: false, message: e.message });
            }
        };
        ws.onerror = () => done({ success: false, message: 'خطأ اتصال بقارئ الكروت أثناء المسح.' });
    });

    if (!readRes.success) return readRes;
    if (readRes.alreadyCleared) return readRes;

    const clrBe = await maasaraApi('GET', `/Search/ClearCard/${encodeURIComponent(readRes.operationUid)}`, null, { timeoutMs: 20000 });
    const clrDic = clrBe.data?.ResultDic || clrBe.raw?.Result?.ResultDic || {};
    const clrOpUuid = clrDic.operation_uuid || '';
    if (!clrBe.ok || clrBe.data?.IsDone === false || !clrOpUuid) {
        return {
            success: false,
            message: clrBe.data?.Result || clrBe.message || 'تعذر تجهيز عملية مسح الكارت من منظومة المعصرة'
        };
    }

    return await new Promise((resolve) => {
        let ws = null;
        let settled = false;
        const done = (obj) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { ws && ws.close(); } catch (_) {}
            resolve(obj);
        };
        const timer = setTimeout(() => done({ success: false, message: 'انتهت مهلة تنفيذ مسح الكارت على القارئ.' }), 25000);
        try { ws = new WebSocket(WS_URL); } catch (_) { return done({ success: false, message: 'خدمة قارئ الكروت (UCS 5001) غير متاحة.' }); }
        ws.onopen = () => ws.send(JSON.stringify({ token, service: 'cards', event: 'clear', clear: { operation_uuid: clrOpUuid } }));
        ws.onmessage = (evt) => {
            try {
                const msg = JSON.parse(evt.data);
                if (msg.event === 'error' || msg.status === 'error' || msg.error) {
                    return done({ success: false, message: msg.error?.message || msg.message || 'فشل مسح الشريحة' });
                }
                if (msg.event === 'clear') {
                    return done({ success: true });
                }
            } catch (e) {
                done({ success: false, message: e.message });
            }
        };
        ws.onerror = () => done({ success: false, message: 'خطأ اتصال بقارئ الكروت أثناء مسح الشريحة.' });
    });
}

async function writeMaasaraCardViaUcs({
    cardData,
    cardType = 1,
    detectGenerationType = 'g1',
    isReplaceCard = false,
    customerCode = '',
    clearFirst = false
}) {
    const token = await getMaasaraUcsToken();

    if (clearFirst) {
        const clr = await clearMaasaraCardViaUcs(token);
        if (!clr.success && !clr.alreadyCleared) {
            return { success: false, message: 'فشل مسح الكارت قبل إعادة الكتابة: ' + (clr.message || '') };
        }
    }

    const executeWriteOnce = async () => {
        const normGen = String(detectGenerationType || 'g1').toLowerCase();
        const useIssueCard = Boolean(isReplaceCard && (normGen === 'g1' || normGen === 'generic'));
        const prepEndpoint = useIssueCard ? '/Search/IssueCard' : '/Search/WriteCard';
        const prepBody = useIssueCard
            ? {
                meter_payload: cardData,
                DetectCardGenerationType: normGen || 'g1'
            }
            : {
                cardData,
                cardType: Number(cardType || 1),
                DetectCardGenerationType: normGen || 'g1',
                IsReplaceCard: Boolean(isReplaceCard),
                ...(customerCode ? { CustomerCode: String(customerCode) } : {})
            };

        const prep = await maasaraApi('POST', prepEndpoint, prepBody, { timeoutMs: 25000 });
        const dic = prep.data?.ResultDic || prep.raw?.Result?.ResultDic || {};
        const opUuid = dic.operation_uuid || '';
        const genWrite = String(dic.GenerationCardType || normGen || 'g1').toLowerCase();
        const resolvedCardUid = dic.card_uuid || dic.Card_uuid || '';
        const resolvedMeterUid = dic.Meter_uuid || dic.meter_uuid || '';
        const resolvedCustCode = dic.Customer_Code || customerCode || '';

        if (!prep.ok || prep.data?.IsDone === false || !opUuid) {
            const innerErr = (prep.data && typeof prep.data.Result === 'string' && prep.data.Result.trim())
                ? prep.data.Result.trim()
                : (prep.data?.ReasonPhrase || prep.message || '');
            return {
                success: false,
                message: (innerErr && innerErr !== 'تمت العملية بنجاح') ? innerErr : 'تعذر تجهيز بيانات الكتابة للشريحة من منظومة المعصرة'
            };
        }

        // Sync Maasara server status/card metadata just like MainCtrl.$scope.write after IssueCard
        if (useIssueCard && resolvedCustCode) {
            maasaraApi('GET', `/Meter/UpdateAccountMeterStatusByAccountCode?CustomerCode=${encodeURIComponent(resolvedCustCode)}&status=2`).catch(() => null);
            maasaraApi('POST', '/Customer/UpdateAccountCardDetails', {
                CardUid: resolvedCardUid,
                MeterUid: resolvedMeterUid,
                GenerationType: genWrite,
                CustomerCode: resolvedCustCode
            }).catch(() => null);
        }

        const needsPerso = !useIssueCard && genWrite === 'g0';
        return await new Promise((resolve) => {
            let ws = null;
            let settled = false;
            let step = needsPerso ? 'perso' : 'write';

            const done = (obj) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                try { ws && ws.close(); } catch (_) {}
                resolve(obj);
            };

            const timer = setTimeout(() => {
                done({ success: false, message: 'انتهت مهلة كتابة الكارت على القارئ (المعصرة).' });
            }, 35000);

            const sendStep = () => {
                if (step === 'perso') {
                    ws.send(JSON.stringify({ token, service: 'cards', event: 'perso', perso: { operation_uuid: opUuid } }));
                } else {
                    ws.send(JSON.stringify({ token, service: 'cards', event: 'write', write: { operation_uuid: opUuid } }));
                }
            };

            try {
                ws = new WebSocket(WS_URL);
            } catch (_) {
                return done({ success: false, message: 'خدمة قارئ الكروت (UCS 5001) غير متاحة.' });
            }

            ws.onopen = sendStep;
            ws.onmessage = (evt) => {
                try {
                    const msg = JSON.parse(evt.data);
                    if (msg.event === 'error' || msg.status === 'error' || msg.error) {
                        const errMsg = String(msg.error?.message || msg.message || 'فشل تنفيذ العملية على الكارت');
                        if (step === 'perso' && /already|active/i.test(errMsg)) {
                            step = 'write';
                            return sendStep();
                        }
                        const isCardActive = /card is active|already active/i.test(errMsg);
                        return done({ success: false, isCardActive, message: errMsg });
                    }
                    if (step === 'perso' && msg.event === 'perso') {
                        step = 'write';
                        return sendStep();
                    }
                    if (step === 'write' && msg.event === 'write') {
                        return done({
                            success: true,
                            operationUuid: opUuid,
                            cardUid: resolvedCardUid,
                            meterUid: resolvedMeterUid,
                            generationType: genWrite
                        });
                    }
                } catch (e) {
                    done({ success: false, message: e.message });
                }
            };
            ws.onerror = () => done({ success: false, message: 'خطأ اتصال بقارئ الكروت (UCS 5001).' });
        });
    };

    let writeResult = await executeWriteOnce();
    // If UCS refused write because the replacement card still holds old data ("card is active"), clear & retry once
    if (!writeResult.success && writeResult.isCardActive && !clearFirst) {
        const clrRetry = await clearMaasaraCardViaUcs(token);
        if (clrRetry.success || clrRetry.alreadyCleared) {
            writeResult = await executeWriteOnce();
        }
    }
    return writeResult;
}

async function readMaasaraCustomerCard(options = {}) {
    const ucsRead = await readMaasaraCardViaUcs({ expectedType: 'client' });
    if (!ucsRead.success) return ucsRead;

    const rRes = await maasaraApi('POST', '/Recharge/ReadCard', { Data: ucsRead.meterPayload }, { timeoutMs: 20000 });
    let raw = rRes.ok ? rRes.data : null;

    if (!raw || !raw.Account) {
        const sRes = await maasaraApi('POST', '/Search/SearchByReadCard', { Data: ucsRead.meterPayload }, { timeoutMs: 20000 }).catch(() => null);
        if (sRes?.ok && sRes.data) raw = sRes.data;
    }
    if (!raw || !raw.Account) {
        const sRes2 = await maasaraApi('POST', '/Search/ReadCard', { Data: ucsRead.meterPayload }, { timeoutMs: 20000 }).catch(() => null);
        if (sRes2?.ok && sRes2.data) raw = sRes2.data;
    }

    // If backend read returned meter/customer identifiers without full Account object, resolve Account live
    if (raw && !raw.Account && (raw.MeterSerialNumber || raw.MeterNumber || raw.CustomerCode || raw.AccountId)) {
        const fallbackAccId = await resolveMaasaraAccountId(raw.AccountId || raw.MeterSerialNumber || raw.MeterNumber || raw.CustomerCode).catch(() => null);
        if (fallbackAccId) {
            const fullFallback = await getMaasaraCustomerFull(`MAASARA-${fallbackAccId}`).catch(() => null);
            if (fullFallback?.success && fullFallback.raw) {
                raw.Account = fullFallback.raw;
            }
        }
    }

    if (!raw || !raw.Account) {
        return {
            success: false,
            live: true,
            status: 'backend_read_failed',
            message: rRes.message || 'تعذر قراءة بيانات المشترك من خادم المعصرة'
        };
    }

    const acc = raw.Account || {};
    const cust = acc.Customer || {};
    const full = await getMaasaraCustomerFull(`MAASARA-${acc.Id}`).catch(() => null);
    const normCustomer = full?.customer || normalizeMaasaraCustomer(cust, acc);

    // Compute exact fees & debits from Recharge/ReadCard just like RechargeCtrl
    let computedFees = Number(raw.Order?.FeesAmount || 0);
    if (Array.isArray(raw.AllAccountTampers)) {
        for (const t of raw.AllAccountTampers) {
            if (t.IsTamperToPay && t.PaymentStatus === 2) computedFees += Number(t.Amount || 0);
        }
    }
    if (Array.isArray(raw.OverConsumptionFees)) {
        for (const f of raw.OverConsumptionFees) computedFees += Number(f.Amount || 0);
    }
    if (Array.isArray(raw.TariffDifferences)) {
        for (const f of raw.TariffDifferences) computedFees += Number(f.TariffDifferenceAmount || 0);
    }
    if (Array.isArray(raw.AccountDebits)) {
        for (const d of raw.AccountDebits) computedFees += Number(d.ValueOfRequiredMonths || 0);
    }
    if (Array.isArray(raw.ExceptionMonthlyFees)) {
        for (const e of raw.ExceptionMonthlyFees) computedFees += Number(e.FeeAmount || 0);
    }

    const totalDebitAmt = Number(raw.TotalDebitAmount || 0);
    const minCharge = Math.max(0, Number(raw.MinimumCharge || normCustomer.minCharge || 20) + computedFees + totalDebitAmt - Number(raw.AdvancePayment?.RemainingAmount || 0));

    _lastReadRechargeSession = {
        accountId: acc.Id,
        customerCode: acc.CustomerCode,
        meterNumber: normCustomer.meterNumber,
        meterPayload: ucsRead.meterPayload,
        cardUuid: ucsRead.cardUuid,
        generationType: acc.GenerationCardType || ucsRead.generationType || 'g1',
        rechargeData: raw,
        ts: Date.now()
    };

    const meterBalance = Number(raw.MeterBalance ?? normCustomer.currentBalance ?? 0);
    const seqOnMeter = Number(raw.OrderSequenceOnMeter ?? raw.Order?.OrderSequence ?? acc.Meter?.OrderSequence ?? normCustomer.sequenceOnMeter ?? normCustomer.chargeSequence ?? 1);
    const sysSeq = Number(raw.OrderSequenceOnSystem ?? normCustomer.chargeSequence ?? seqOnMeter ?? 1);
    const totalSysAmt = Number(raw.TotalAmountOnSystem || normCustomer.totalRechargeAmount || 0);
    const totalMeterAmt = Number(raw.TotalAmountOnMeter || normCustomer.totalMeterRechargeAmount || totalSysAmt || 0);
    const lastRead = raw.CurrentMeterTimeStamp || acc.LastRechargeDate || normCustomer.lastReadDate || '';

    normCustomer.chargeSequence = sysSeq;
    normCustomer.chargeSequenceOnMeter = seqOnMeter;
    normCustomer.meterChargeSequence = seqOnMeter;
    normCustomer.sequenceOnMeter = seqOnMeter;
    normCustomer.totalRechargeAmount = totalSysAmt;
    normCustomer.totalSystemCharges = totalSysAmt;
    normCustomer.totalMeterRechargeAmount = totalMeterAmt;
    normCustomer.totalMeterCharges = totalMeterAmt;
    normCustomer.totalRechargeAmountOnMeter = totalMeterAmt;
    normCustomer.lastReadDate = lastRead;
    normCustomer.lastChargeDate = raw.LatestTransactionDate || normCustomer.lastChargeDate || acc.LastRechargeDate || '';

    try {
        const uc = require('./unifiedCardClient');
        if (typeof uc.applySequenceOverride === 'function') uc.applySequenceOverride(normCustomer);
    } catch (_) {}

    const cardData = {
        id: normCustomer.id,
        maasaraAccountId: acc.Id,
        sourceSystem: 'maasara',
        meterNumber: normCustomer.meterNumber,
        code: normCustomer.code,
        customerName: normCustomer.name,
        remainingBalance: meterBalance,
        chargeSequence: normCustomer.chargeSequence,
        sequenceOnMeter: seqOnMeter,
        totalSystemCharges: normCustomer.totalSystemCharges ?? totalSysAmt,
        totalRechargeAmount: normCustomer.totalRechargeAmount ?? totalSysAmt,
        totalMeterRechargeAmount: totalMeterAmt,
        totalRechargeAmountOnMeter: totalMeterAmt,
        consumptionSlice: Number(raw.SliceNo || 1),
        lastChargeDate: normCustomer.lastChargeDate,
        lastReadDate: lastRead,
        cardInsertionDate: lastRead,
        cardInMeterDate: lastRead,
        meterTotalDebit: totalDebitAmt,
        meterCompanyName: 'المعصرة',
        cardUuid: ucsRead.cardUuid
    };

    return {
        success: true,
        live: true,
        sourceSystem: 'maasara',
        isCustomerCard: true,
        cardType: 'كارت مشترك (المعصرة)',
        vendorId: ucsRead.vendorId || 5,
        vendorName: 'المعصرة (El Maasara)',
        generationType: normCustomer.generationType,
        hasCharge: Boolean(acc.IsCardCharged),
        message: 'تمت قراءة كارت مشترك المعصرة بنجاح.',
        customerId: normCustomer.id,
        data: cardData,
        customer: normCustomer,
        financials: {
            debts: full?.financials?.debts ?? totalDebitAmt,
            monthlyInstallment: full?.financials?.monthlyInstallment ?? 0,
            fees: Number(computedFees.toFixed(2)),
            credits: Number(raw.AdvancePayment?.RemainingAmount || 0),
            abuses: full?.financials?.abuses ?? 0,
            minCharge: Number(minCharge.toFixed(2)),
            maxCharge: normCustomer.maxCharge,
            cardPrice: normCustomer.cardPrice,
            detailedDebts: full?.financials?.detailedDebts || []
        }
    };
}

async function writeMaasaraCharge(params = {}) {
    const accId = await resolveMaasaraAccountId(params.id || params.maasaraAccountId || params.meterNumber || params.code);
    if (!accId) return { success: false, message: 'تعذر تحديد حساب المشترك في منظومة المعصرة' };

    // Use fresh session if available and recent (<10 min) for same account, otherwise re-read card
    let session = (_lastReadRechargeSession && String(_lastReadRechargeSession.accountId) === String(accId) && (Date.now() - _lastReadRechargeSession.ts) < 600000)
        ? _lastReadRechargeSession
        : null;

    if (!session) {
        const readRes = await readMaasaraCustomerCard({ mode: 'charge' });
        if (!readRes.success) return readRes;
        session = _lastReadRechargeSession;
    }

    const rData = JSON.parse(JSON.stringify(session.rechargeData));
    const totalAmount = Number(params.rechargeAmount || params.totalAmount || 0);
    if (!Number.isFinite(totalAmount) || totalAmount <= 0) {
        return { success: false, message: 'يرجى إدخال قيمة شحن صحيحة' };
    }

    rData.CardData = session.meterPayload;
    rData.Order = rData.Order || {};
    rData.Order.AccountId = Number(accId);
    rData.Order.Account = rData.Account;
    rData.Order.MeterBalance = rData.MeterBalance;
    rData.Order.TotalAmount = totalAmount;
    rData.Order.NetAmount = Number(params.netPrice || totalAmount);
    rData.Order.IsChequePayment = Number(params.paymentTypeId) === 2;
    if (params.chequeNo) rData.Order.ChequeNo = String(params.chequeNo);

    const chgRes = await maasaraApi('POST', '/Recharge/RechargeCard', rData, { timeoutMs: 25000 });
    if (!chgRes.ok || !chgRes.data?.CardData) {
        return {
            success: false,
            sourceSystem: 'maasara',
            message: chgRes.message || 'تعذر تسجيل الشحنة في منظومة المعصرة'
        };
    }

    const encryptionData = chgRes.data.CardData;
    const customerCode = session.customerCode || rData.Account?.CustomerCode || params.customerCode || '';

    await maasaraApi('POST', '/Order/UpdateOrderEncryptionData', {
        CustomerCode: customerCode,
        encryptionData: encryptionData
    }).catch(() => null);

    const phys = await writeMaasaraCardViaUcs({
        cardData: encryptionData,
        cardType: 0,
        detectGenerationType: session.generationType || 'g1',
        isReplaceCard: false,
        customerCode
    });

    if (!phys.success) {
        return {
            success: false,
            sourceSystem: 'maasara',
            message: 'تم تسجيل الشحنة بالسيرفر لكن تعذرت الكتابة على الكارت: ' + (phys.message || '')
        };
    }

    const orderId = chgRes.data.Order?.Id || chgRes.data.OrderId || chgRes.data.Id || ('MAASARA-CHG-' + Date.now());
    if (chgRes.data.Order?.Id || chgRes.data.OrderId) {
        const oid = chgRes.data.Order?.Id || chgRes.data.OrderId;
        await maasaraApi('GET', `/Order/UpdateOrderIsWrittenOnCard/?orderId=${oid}&isWrittenOnCard=true`).catch(() => null);
    }

    _lastReadRechargeSession = null;
    invalidateMaasaraAccountCache(accId);

    return {
        success: true,
        sourceSystem: 'maasara',
        chargeId: String(orderId),
        physicalWrite: phys,
        data: chgRes.data,
        message: 'تمت كتابة الشحنة بنجاح على كارت المعصرة وحفظ العملية بالمنظومة.'
    };
}

async function replaceMaasaraCard(params = {}, withCharge = false) {
    const accId = await resolveMaasaraAccountId(params.id || params.maasaraAccountId || params.meterNumber || params.code);
    if (!accId) return { success: false, live: true, message: 'تعذر تحديد حساب المشترك في منظومة المعصرة' };

    const full = await getMaasaraCustomerFull(`MAASARA-${accId}`);
    if (!full.success) return { ...full, live: true };

    // Match Maasara CardCtrl & ReplaceWithoutRechargeCtrl: detect card type/generation without failing on blank cards
    const ucsDetect = await detectMaasaraCardViaUcs({ expectedType: 'client' });
    if (!ucsDetect.success) {
        return ucsDetect;
    }

    const accountGen = String(full.customer.generationType || 'g1').toLowerCase();
    const detectedGen = String(ucsDetect.generationType || accountGen || 'g1').toLowerCase();
    if (accountGen === 'g1' && detectedGen === 'g0') {
        return {
            success: false,
            live: true,
            sourceSystem: 'maasara',
            message: 'لا يمكن تحويل من جى1 الى جى0'
        };
    }

    const onSameCard = Boolean(params.onSameCard || params.OnSameCard);
    const isCardPrice = withCharge ? (!onSameCard && params.isCardPrice !== false) : Boolean(params.isCardPrice === true);
    const cardPrice = isCardPrice ? Number(params.cardPrice ?? full.customer.cardPrice ?? 30) : 0;
    const chargeAmt = withCharge ? Number(params.rechargeAmount || params.chargeAmount || 0) : 0;
    const netAmt = withCharge ? Number(params.netPrice ?? chargeAmt) : 0;

    const reqPayload = {
        AccountId: Number(accId),
        ModificationStyle: 0,
        CreateCardType: 1,
        CardPrice: cardPrice,
        IsCardPrice: isCardPrice,
        IsCharge: Boolean(withCharge && chargeAmt > 0),
        ChargeAmount: withCharge ? chargeAmt : (isCardPrice ? cardPrice : 0),
        TotalAmount: chargeAmt,
        CashAmount: chargeAmt,
        NetAmount: netAmt,
        IsSameCard: onSameCard,
        OnSameCard: onSameCard,
        TampersToRemove: [],
        FCRN: params.fcrn || params.receiptNumber || ''
    };

    const repRes = await maasaraApi('POST', '/Card/ReplaceCard', reqPayload, { timeoutMs: 25000 });
    if (!repRes.ok || !repRes.data) {
        return {
            success: false,
            live: true,
            sourceSystem: 'maasara',
            message: repRes.message || 'تعذر إصدار الكارت البديل في منظومة المعصرة'
        };
    }

    const cardCryptogram = typeof repRes.data === 'string'
        ? repRes.data
        : (repRes.data.CardData || repRes.data.cardData || repRes.data.Result || '');
    if (!cardCryptogram) {
        return {
            success: false,
            live: true,
            sourceSystem: 'maasara',
            message: 'لم يتم إرجاع بيانات تشفير الكارت البديل من المعصرة'
        };
    }

    // Maasara replacement cards always pass isReplaceCard=true and cardType=1;
    // when onSameCard is selected, clear the existing card data before writing the replacement cryptogram.
    const phys = await writeMaasaraCardViaUcs({
        cardData: cardCryptogram,
        cardType: 1,
        detectGenerationType: detectedGen || accountGen || 'g1',
        isReplaceCard: true,
        customerCode: full.customer.code,
        clearFirst: onSameCard
    });

    if (!phys.success) {
        // Roll back card number / pending recharge order on Maasara if physical write fails (matching CardCtrl)
        await maasaraApi('GET', `/Order/ReturnCardNumberBeforeReplace/${encodeURIComponent(accId)}`).catch(() => null);
        if (withCharge && chargeAmt > 0) {
            await maasaraApi('GET', `/Order/UpdateLastOrderToCancel/${encodeURIComponent(accId)}`).catch(() => null);
        }
        return {
            success: false,
            live: true,
            sourceSystem: 'maasara',
            message: 'تعذرت كتابة الكارت البديل على الشريحة: ' + (phys.message || '')
        };
    }

    const repOrderId = repRes.data?.Order?.Id || repRes.data?.OrderId || repRes.raw?.OrderId;
    if (repOrderId) {
        await maasaraApi('GET', `/Order/UpdateOrderIsWrittenOnCard/?orderId=${repOrderId}&isWrittenOnCard=true`).catch(() => null);
    }

    invalidateMaasaraAccountCache(accId);

    return {
        success: true,
        live: true,
        sourceSystem: 'maasara',
        chargeId: String(repOrderId || ('MAASARA-REP-' + Date.now())),
        detectedCard: {
            cardType: ucsDetect.cardType || 'client',
            generationType: phys.generationType || detectedGen || full.customer.generationType,
            vendorId: ucsDetect.vendorId || 5,
            vendorName: 'المعصرة (El Maasara)',
            meterTypeName: full.customer.meterTypeName
        },
        physicalWrite: phys,
        data: repRes.data,
        message: 'تمت قراءة نوع الكارت وتخصيصه وبرمجة الكارت البديل (المعصرة) بنجاح.'
    };
}

function normalizeMaasaraControlCard(resData = {}, ucsRead = {}, isCollection = false) {
    const firstItem = Array.isArray(resData.Items) ? resData.Items[0] : null;
    const cc = resData.ControlCard || resData.Card || firstItem?.ControlCard || firstItem?.Card || resData || {};
    const emp = cc.Employee || firstItem?.Employee || {};
    const meters = Array.isArray(resData.Items) ? resData.Items : (Array.isArray(cc.MeterData) ? cc.MeterData : (Array.isArray(resData.MeterData) ? resData.MeterData : []));

    const cardId = String(cc.CardId || cc.Id || resData.CardId || ucsRead.cardUuid || '');
    return {
        id: cardId,
        cardId: cardId,
        sourceSystem: 'maasara',
        isMaasara: true,
        isCollection: Boolean(isCollection),
        vendorCode: 5,
        vendorName: 'المعصرة (El Maasara)',
        companyName: 'المعصرة',
        generationType: ucsRead.generationType || 'g1',
        technicianCode: emp.NationalId || emp.Id || cc.EmployeeId || '',
        technicianName: emp.Name || resData.EmployeeName || '',
        empId: emp.Id || cc.EmployeeId || null,
        controlOperationType: cc.ControlCardOperationTypeEnum ?? cc.ControlOperationType ?? '',
        controlOperationTypeName: cc.CardInfo || cc.OperationName || (isCollection ? 'تجميع قراءات' : 'كارت تحكم (المعصرة)'),
        meterTypeName: cc.MeterTypeName || 'عداد المعصرة',
        cardIssueDate: cc.StartDate || cc.CreationtDate || '',
        activationDate: cc.StartDate || '',
        expiryDate: cc.ExpirationDate || '',
        status: 'مفعل',
        decodedFromHardware: true,
        syncedWithMeedco: true,
        readAt: new Date().toLocaleString('ar-EG'),
        meterData: meters.map((m, idx) => ({
            id: m.AccountId || m.MeterSerial || idx + 1,
            meterNumber: m.MeterSerial || m.SerialNumber || '-',
            customerName: m.CustomerName || '-',
            customerCode: m.CustomerCode || '-',
            remainingBalance: m.RemainingBalance ?? m.Balance ?? 0,
            lastReadingDate: m.MeterTimeStamp || m.ReadDate || m.CreationDate || '',
            tamperStatus: m.TamperInfo || (m.HasTamper ? 'يوجد تلاعب' : 'طبيعي'),
            raw: m
        }))
    };
}

async function readMaasaraControlCard({ collectionMode = false } = {}) {
    const ucsRead = await readMaasaraCardViaUcs({ expectedType: 'control' });
    if (!ucsRead.success) return ucsRead;

    let res = null;
    let isCollection = Boolean(collectionMode);

    if (collectionMode) {
        res = await maasaraApi('POST', '/Card/ReadCollectionCardData', {
            Page: 1,
            Sort: '',
            ItemsPerPage: '50',
            CardData: ucsRead.meterPayload
        }, { timeoutMs: 25000 });
    } else {
        res = await maasaraApi('POST', '/Card/ReadAllControlCardData', { Data: ucsRead.meterPayload }, { timeoutMs: 25000 });
        if (!res.ok || !res.data) {
            const launchRes = await maasaraApi('POST', '/Card/ReadControlLaunchData', { Data: ucsRead.meterPayload }, { timeoutMs: 25000 });
            if (launchRes.ok && launchRes.data) res = launchRes;
        }
        if ((!res || !res.ok || !res.data)) {
            const collRes = await maasaraApi('POST', '/Card/ReadCollectionCardData', {
                Page: 1,
                Sort: '',
                ItemsPerPage: '50',
                CardData: ucsRead.meterPayload
            }, { timeoutMs: 25000 });
            if (collRes.ok && collRes.data) {
                res = collRes;
                isCollection = true;
            }
        }
    }

    if (!res || !res.ok || !res.data) {
        return {
            success: false,
            live: true,
            status: 'read_failed',
            vendorId: 5,
            vendorCode: 5,
            vendorName: 'المعصرة (El Maasara)',
            message: res?.message || 'تعذر قراءة بيانات كارت التحكم من منظومة المعصرة'
        };
    }

    const card = normalizeMaasaraControlCard(res.data, ucsRead, isCollection);
    _lastReadControlSession = {
        cardId: card.cardId,
        empId: card.empId,
        startDate: card.activationDate,
        expiryDate: card.expiryDate,
        meterPayload: ucsRead.meterPayload,
        isCollection,
        generationType: ucsRead.generationType,
        card,
        ts: Date.now()
    };

    return {
        success: true,
        live: true,
        sourceSystem: 'maasara',
        status: 'success',
        card,
        data: card,
        message: 'تمت قراءة كارت تحكم المعصرة بنجاح.'
    };
}

async function renewMaasaraControlCard({ cardId = null, collectionMode = false } = {}) {
    let session = (_lastReadControlSession && (Date.now() - _lastReadControlSession.ts) < 600000 && (!cardId || String(_lastReadControlSession.cardId) === String(cardId)))
        ? _lastReadControlSession
        : null;

    if (!session || !session.meterPayload) {
        const readRes = await readMaasaraControlCard({ collectionMode });
        if (!readRes.success) return readRes;
        session = _lastReadControlSession;
    }

    const datesRes = await maasaraApi('GET', '/Card/GetControlCardDates');
    const newStart = (datesRes.ok && Array.isArray(datesRes.data) && datesRes.data[0])
        ? datesRes.data[0]
        : new Date().toISOString();
    const newExp = (datesRes.ok && Array.isArray(datesRes.data) && datesRes.data[1])
        ? datesRes.data[1]
        : new Date(Date.now() + 7 * 86400000).toISOString();

    const isCollection = Boolean(collectionMode || session.isCollection);
    const endpoint = isCollection ? '/Card/UpdateCollectionCardExpirationDate' : '/Card/UpdateControlCardExpirationDate';
    const payload = {
        CardToken: session.meterPayload,
        NewExpirationDate: newExp,
        ...(session.empId ? { EmpId: session.empId } : {})
    };

    const upRes = await maasaraApi('POST', endpoint, payload, { timeoutMs: 25000 });
    if (!upRes.ok || !upRes.data) {
        return {
            success: false,
            sourceSystem: 'maasara',
            status: 'renew_failed',
            message: upRes.message || 'تعذر توليد بيانات تجديد كارت التحكم من منظومة المعصرة'
        };
    }

    const cryptogram = typeof upRes.data === 'string' ? upRes.data : (upRes.data.CardToken || upRes.data.CardData || '');
    if (!cryptogram) {
        return {
            success: false,
            sourceSystem: 'maasara',
            status: 'renew_failed',
            message: 'لم يتم استلام بيانات الشريحة الجديدة من منظومة المعصرة'
        };
    }

    const phys = await writeMaasaraCardViaUcs({
        cardData: cryptogram,
        cardType: isCollection ? 3 : 2,
        detectGenerationType: session.generationType || 'g1',
        isReplaceCard: true,
        clearFirst: true
    });

    if (!phys.success) {
        return {
            success: false,
            sourceSystem: 'maasara',
            status: 'write_failed',
            message: 'تم التحديث بالسيرفر ولكن تعذرت الكتابة على الشريحة: ' + (phys.message || '')
        };
    }

    const updatedCard = {
        ...session.card,
        cardIssueDate: newStart,
        activationDate: newStart,
        expiryDate: newExp,
        renewedAt: new Date().toLocaleString('ar-EG')
    };
    _lastReadControlSession = null;

    return {
        success: true,
        sourceSystem: 'maasara',
        status: 'success',
        cardId: updatedCard.cardId,
        card: updatedCard,
        data: updatedCard,
        renewedAt: updatedCard.renewedAt,
        message: `تم تجديد كارت تحكم المعصرة وكتابة الصلاحية الجديدة على الشريحة بنجاح (${updatedCard.cardId}).`
    };
}

async function fetchMaasaraCustomerInfoRaw(customerCode, year) {
    return await maasaraApi('POST', '/Customer/GetCustomerInfo', {
        Year: String(year || new Date().getFullYear()),
        CustomerCode: String(customerCode || '').trim(),
        CardToken: '',
        IsReplaceMeter: 0
    }, { timeoutMs: 25000 });
}

async function getMaasaraChargesByYear(idOrTerm, year) {
    const full = await getMaasaraCustomerFull(idOrTerm);
    if (!full.success || !full.customer?.code) {
        return { success: false, message: full.message || 'لم يتم العثور على مشترك المعصرة', data: [] };
    }
    const yr = Number(year || new Date().getFullYear());
    const infoRes = await fetchMaasaraCustomerInfoRaw(full.customer.code, yr);
    if (!infoRes.ok || !infoRes.data) {
        return { success: false, message: infoRes.message || 'تعذر جلب شحنات السنة من المعصرة', data: [] };
    }
    const list = Array.isArray(infoRes.data.Recharges) ? infoRes.data.Recharges : [];
    const sorted = [...list].sort((a, b) => Number(a.Month || 0) - Number(b.Month || 0));
    return {
        success: true,
        sourceSystem: 'maasara',
        data: sorted.map(r => ({
            month: r.Month,
            chargeValue: Number(r.Value || 0)
        }))
    };
}

async function getMaasaraCustomerProfileInfo(idOrTerm, year = null) {
    const full = await getMaasaraCustomerFull(idOrTerm);
    if (!full || !full.success || !full.customer) {
        return { success: false, message: full?.message || 'لم يتم العثور على مشترك المعصرة' };
    }
    const c = full.customer;
    const yr = Number(year || new Date().getFullYear());
    const profKey = `${c.maasaraAccountId || c.id}:${yr}`;
    const cachedProf = _profileInfoCache.get(profKey);
    if (cachedProf && (Date.now() - cachedProf.ts) < MAASARA_DATA_CACHE_TTL_MS) {
        return cachedProf.value;
    }

    const usePreFetchedInfo = full.rawCustomerInfo && yr === new Date().getFullYear();
    const [infoRes, movRes] = await Promise.all([
        usePreFetchedInfo
            ? Promise.resolve({ ok: true, data: full.rawCustomerInfo })
            : (c.code ? fetchMaasaraCustomerInfoRaw(c.code, yr) : Promise.resolve({ ok: false, data: null })),
        getMaasaraMeterMovements(c.id).catch(() => null)
    ]);

    const info = (infoRes && infoRes.ok && infoRes.data) ? infoRes.data : {};
    const acc = info.Account || full.rawAccount || {};

    const toTs = (v) => {
        if (!v) return 0;
        const t = new Date(v).getTime();
        return Number.isFinite(t) ? t : 0;
    };

    const rawReadings = Array.isArray(info.MeterReadings) ? [...info.MeterReadings] : [];
    rawReadings.sort((a, b) => Math.max(toTs(b.MeterDate), toTs(b.CreationTime)) - Math.max(toTs(a.MeterDate), toTs(a.CreationTime)));
    const latestReading = rawReadings[0] || {};

    const rawTxs = Array.isArray(info.MeterTransActions) ? [...info.MeterTransActions] : [];
    rawTxs.sort((a, b) => toTs(b.TransactionDate) - toTs(a.TransactionDate) || Number(b.OrderSequence || 0) - Number(a.OrderSequence || 0));
    const latestTx = rawTxs[0] || full.lastChargeResult?.latestTransaction || null;

    const rawCons = Array.isArray(info.Consumptions) ? [...info.Consumptions] : [];
    rawCons.sort((a, b) => (Number(b.Year || 0) - Number(a.Year || 0)) || (Number(b.Month || 0) - Number(a.Month || 0)));
    const latestCons = rawCons[0] || null;

    const rawRecharges = Array.isArray(info.Recharges) ? [...info.Recharges] : [];
    rawRecharges.sort((a, b) => Number(a.Month || 0) - Number(b.Month || 0));

    const advDetails = Array.isArray(info.AdvancePayment?.AdvancePaymentDetails) ? info.AdvancePayment.AdvancePaymentDetails : [];
    const advRem = info.AdvancePayment?.RemainingAmount != null
        ? Number(info.AdvancePayment.RemainingAmount)
        : (full.financials?.advancePaymentRemaining ?? 0);

    const rawDebits = Array.isArray(info.AccountDebits) && info.AccountDebits.length > 0
        ? info.AccountDebits
        : (Array.isArray(info.Debts) ? info.Debts : []);
    const detailedDebts = rawDebits.length > 0
        ? rawDebits.map((d) => {
            const totalAmt = Number(d.TotalAmountWithInterest ?? d.TotalAmount ?? 0);
            const remAmt = Number(d.RemainingAmount ?? 0);
            const paidAmt = Number(Math.max(0, totalAmt - remAmt).toFixed(2));
            return {
                id: d.Id,
                startDate: d.DebitDate || d.NextInstallmentDate || '',
                debtName: String(d.DebitType?.Name || d.DebitTypeName || 'مديونية').trim(),
                totalAmount: totalAmt,
                installmentAmount: Number(d.InstallmentValue || 0),
                paidInstallmentCount: d.PaidInstallmentsCount ?? null,
                remainAmount: remAmt,
                paiedAmount: paidAmt,
                installmentCount: Number(d.NumberOfInstallments || 1)
            };
        })
        : (full.financials?.detailedDebts || []).map((d) => ({
            id: d.id,
            startDate: d.startDate,
            debtName: d.debtTypeName,
            totalAmount: d.totalDebtAmount,
            installmentAmount: d.installmentAmount,
            paidInstallmentCount: null,
            remainAmount: d.remainingAmount,
            paiedAmount: d.paidAmount,
            installmentCount: d.installmentsCount
        }));

    const movesFallback = movRes?.success ? (movRes.data?.meterMoves || []) : [];
    const financialTransactions = rawTxs.length > 0
        ? rawTxs.map((t, idx) => ({
            id: t.Id || t.OrderId || `MS-TX-${idx + 1}`,
            chargeNumber: String(t.OrderSequence ?? (idx + 1)),
            chargeDate: t.TransactionDate || '',
            chargeType: String(t.OrderStatus || 'شحن كارت'),
            price: Number(t.TotalAmount ?? 0),
            netCharge: Number(t.NetAmount ?? t.CachValue ?? 0),
            fees: Number(t.FeesAmount ?? 0),
            debit: Number(t.DebitAmount ?? t.MeterDebitAmount ?? 0),
            credit: Number(t.AdvancePaymentValue ?? 0),
            abuse: Number(t.AccountTamperFees ?? 0),
            rechargeCenter: t.User?.PointOfSale?.Name || c.subAdministrationName || 'بنى مزار شرق',
            userName: t.User?.UserName || '-',
            chargeStatus: String(t.OrderStatus || 'شحنة ناجحة')
        }))
        : movesFallback.map((m) => ({
            id: m.id,
            chargeNumber: m.recieptNumber,
            chargeDate: m.moveDate,
            chargeType: m.changeType,
            price: Number(m.price ?? m.chargeValue ?? 0),
            netCharge: Number(m.netCharge ?? m.chargeValue ?? 0),
            fees: Number(m.fees ?? 0),
            debit: Number(m.debit ?? 0),
            credit: Number(m.credit ?? 0),
            abuse: Number(m.abuse ?? 0),
            rechargeCenter: m.rechargeCenterCode || c.subAdministrationName,
            userName: m.changerName || '-',
            chargeStatus: m.status || 'ناجح'
        }));

    const totalChargesSum = info.TotalAmountOnMeter != null
        ? Number(info.TotalAmountOnMeter)
        : (latestReading.TotalRechargeAmount != null
            ? Number(latestReading.TotalRechargeAmount)
            : rawTxs.reduce((s, t) => s + Number(t.TotalAmount || 0), 0));

    const cashBal = info.remainingBalance != null ? Number(info.remainingBalance) : (latestReading.RemainingBalance != null ? Number(latestReading.RemainingBalance) : 0);
    const kwBal = info.remainingPower != null ? Number(info.remainingPower) : (latestReading.RemainingPower != null ? Number(latestReading.RemainingPower) : 0);
    const curCons = info.currentConsumption != null ? Number(info.currentConsumption) : (latestReading.CurrentConsumption != null ? Number(latestReading.CurrentConsumption) : 0);
    const totCons = (info.totalPowerConsumption != null && Number(info.totalPowerConsumption) > 0)
        ? Number(info.totalPowerConsumption)
        : (latestReading.TotalPowerConsumption != null ? Number(latestReading.TotalPowerConsumption) : curCons);
    const totalDebit = info.TotalDebitAmount != null ? Number(info.TotalDebitAmount) : (latestReading.TotalDebtAmount != null ? Number(latestReading.TotalDebtAmount) : (full.financials?.debts ?? 0));

    const techsData = Array.isArray(info.LastTechnicians)
        ? info.LastTechnicians.map((t) => ({
            name: (t.Employee?.Name && String(t.RemovalCardId) === '111111111111111')
                ? 'محمد عبد السلام'
                : (t.Employee?.Name || '-'),
            operationDate: t.RemoveTime || '',
            departmentName: String(t.RemovalCardId) === '111111111111111' ? 'الفنيين' : (t.Employee?.Department?.Name || c.subAdministrationName || '-'),
            eventName: t.EventName || ''
        }))
        : [];

    const lastAmp = (info.MaxDemandInInAmpere != null && String(info.MaxDemandInInAmpere).trim() !== '' && Number(info.MaxDemandInInAmpere) > 0)
        ? info.MaxDemandInInAmpere
        : (latestReading.MaxDemandInInAmpere && String(latestReading.MaxDemandInInAmpere).trim() !== '' ? latestReading.MaxDemandInInAmpere : (info.maxLoad ?? acc.AccountMaxLoad ?? null));
    const lastAmpDate = info.MaxDemandInInAmpereTimestamp || latestReading.MaxDemandInInAmpereTimestamp || '';
    const lastKw = (info.MaxDemandInKW != null && String(info.MaxDemandInKW).trim() !== '' && Number(info.MaxDemandInKW) > 0)
        ? info.MaxDemandInKW
        : (latestReading.MaxDemandInKW && String(latestReading.MaxDemandInKW).trim() !== '' ? latestReading.MaxDemandInKW : null);
    const lastKwDate = info.MaxDemandInKWTimestamp || latestReading.MaxDemandInKWTimestamp || '';
    const tariffMap = await getMaasaraTariffsMap().catch(() => null);
    const resolvedCurrentSlice = computeMaasaraSliceNumber(acc, latestReading, latestCons, tariffMap);

    const profOut = {
        success: true,
        sourceSystem: 'maasara',
        customerId: c.id,
        data: {
            meterData: {
                customerReadData: {
                    code: c.code,
                    name: c.name,
                    address: c.address,
                    oldCode: '-',
                    codeNumber: c.meterNumber,
                    meterNumber: c.meterNumber,
                    unitNationalId: c.nationalId || '-',
                    publicAdministrationName: c.publicAdministrationName,
                    subAdministrationName: c.subAdministrationName,
                    activityName: c.activityName,
                    accountNumber: c.accountRefrence || '-',
                    initialCapacityAmpire: info.maxLoad ?? acc.AccountMaxLoad ?? 80,
                    meterCompanyName: 'المعصرة',
                    meterId: c.meterTypeName,
                    singleOrTipple: c.meterTypeName.includes('ثلاث') ? 'ثلاثي' : 'أحادي',
                    placeDescription: c.placeDescription,
                    subscriptionType: 'المعصرة (مسبق الدفع)',
                    customerType: c.customerTypeName,
                    phoneNumber: c.phone || '-',
                    installationDate: info.MeterInstallationDate || acc.MeterInstallationDate || c.contractingDate || '',
                    techName: techsData[0]?.name || '-',
                    codyName: acc.CustomerCodyName || '-',
                    cardId: latestReading.CardNumber || c.cardNumber || '-'
                },
                monthsConsumption: rawCons.map((mc) => ({
                    year: mc.Year,
                    month: mc.Month,
                    consumption: mc.Value ?? 0,
                    reactiveConsumptionKW: 0,
                    recieptValue: mc.Amount ?? 0,
                    customerService: null,
                    remainingBalance: null,
                    maxPowerAmpere: null,
                    maxPowerKW: null,
                    monthlyPowerCoeffient: null
                })),
                meterMainData: {
                    meterDate: info.CurrentMeterTimeStamp || latestReading.MeterDate || latestReading.CreationTime || c.lastChargeDate || '',
                    cashBalance: cashBal,
                    currentSlice: resolvedCurrentSlice,
                    kwBalance: kwBal,
                    debitDepreciationValue: totalDebit,
                    conductorCase: info.meterStatusCode || (latestReading.MeterStatusCode === '0' ? 'جيد' : (latestReading.MeterStatusCode || 'جيد')),
                    batteryLevel: (info.BattaryStatusCode ?? latestReading.BattaryStatusCode) ? 'غير سليمة' : 'سليمة',
                    groundConsumption: totCons,
                    reverseConsumption: null,
                    lastMonthConsumtion: latestCons ? latestCons.Value : curCons,
                    lastHourConsumption: null,
                    lastWeekConsumption: null,
                    debitConsumption: info.TotalDebitInKw ?? latestReading.TotalDebtInKW ?? 0,
                    monthlyPowerFactor: latestReading.PowerFactor ?? null,
                    valueOfLastCharge: latestTx ? Number(latestTx.TotalAmount ?? 0) : null,
                    maxCurrentAmpereValue: lastAmp,
                    maxCurrentAmpereDate: lastAmpDate,
                    maxCurrentKWValue: lastKw,
                    maxCurrentKWDate: lastKwDate,
                    maxCurrentKWRecieptLastmonth: latestCons ? Number(latestCons.Amount ?? 0) : null,
                    eventsData: techsData.map((t) => ({
                        name: t.eventName || 'حدث فني',
                        operationDate: t.operationDate,
                        removalName: t.name,
                        removalDate: t.operationDate
                    })),
                    techniciansData: techsData
                },
                customerCharge: {
                    lastChargeValue: latestTx ? Number(latestTx.TotalAmount ?? 0) : null,
                    cashBalance: latestTx ? Number(latestTx.NetAmount ?? latestTx.CachValue ?? 0) : null,
                    chargeNumber: c.manualSequenceOverride ? c.chargeSequence : (latestTx?.OrderSequence ?? c.chargeSequence ?? 1),
                    lastChargeDate: latestTx?.TransactionDate || c.lastChargeDate || '',
                    chargeVia: latestTx?.User?.PointOfSale?.Name || latestTx?.User?.UserName || c.subAdministrationName || '-',
                    balanceAfterCharge: totalChargesSum
                },
                maasaraSummary: {
                    totalAmountOnMeter: totalChargesSum,
                    currentConsumption: curCons,
                    totalPowerConsumption: totCons,
                    remainingBalance: cashBal,
                    remainingPower: kwBal,
                    advancePaymentBalance: advRem,
                    totalDebitAmount: totalDebit,
                    totalDebitInKw: Number(info.TotalDebitInKw ?? 0),
                    meterStatus: info.meterStatusCode || 'جيد',
                    batteryStatus: info.BattaryStatusCode ? 'غير سليمة' : 'سليمة',
                    year: yr
                },
                maasaraMeterReadings: rawReadings.map((r) => ({
                    cardNumber: r.CardNumber || '-',
                    meterDate: r.MeterDate || '',
                    creationTime: r.CreationTime || '',
                    remainingBalance: Number(r.RemainingBalance ?? 0),
                    remainingPower: Number(r.RemainingPower ?? 0),
                    currentConsumption: r.CurrentConsumption ?? '0',
                    totalPowerConsumption: r.TotalPowerConsumption ?? r.CurrentConsumption ?? '0',
                    totalRechargeAmount: Number(r.TotalRechargeAmount ?? 0),
                    totalDebtAmount: Number(r.TotalDebtAmount ?? 0),
                    totalDebtInKW: r.TotalDebtInKW ?? '0',
                    maxDemandInKW: r.MaxDemandInKW || '-',
                    maxDemandInKWTimestamp: r.MaxDemandInKWTimestamp || '',
                    maxDemandInInAmpere: r.MaxDemandInInAmpere || '-',
                    maxDemandInInAmpereTimestamp: r.MaxDemandInInAmpereTimestamp || '',
                    powerFactor: r.PowerFactor || '-',
                    orderSequence: r.OrderSequence ?? '-',
                    batteryStatus: r.BattaryStatusCode ? 'غير سليمة' : 'سليمة',
                    creatorBy: r.CreatorBy || '-'
                }))
            },
            paymentData: {
                customerChargesData: rawRecharges.map((r) => ({
                    month: r.Month,
                    chargeValue: Number(r.Value ?? 0)
                })),
                financialTransactions,
                customerDebitsDatas: detailedDebts,
                customerCreditsDatas: advDetails.map((a) => ({
                    startDate: a.CreationTime || a.Date || '',
                    totalAmount: Number(a.Amount ?? 0),
                    paiedAmount: Number((Number(a.Amount ?? 0) - Number(a.RemainingAmount ?? 0)).toFixed(2)),
                    remainAmount: a.IsUsed ? 0 : Number(a.RemainingAmount ?? a.Amount ?? 0),
                    installmentCount: a.ReceiptNumber || '-'
                }))
            }
        }
    };
    _profileInfoCache.set(profKey, { ts: Date.now(), value: profOut });
    return profOut;
}

function findCachedMaasaraMatch(term) {
    ensureCustomersCacheLoaded();
    const raw = String(term || '').trim();
    if (!raw) return null;
    if (isMaasaraId(raw)) {
        const acc = extractMaasaraAccountId(raw);
        if (acc && _customersCache.byAccountId.has(acc)) return _customersCache.byAccountId.get(acc);
    }
    if (_customersCache.byMeter.has(raw)) return _customersCache.byMeter.get(raw);
    if (_customersCache.byCode.has(raw)) return _customersCache.byCode.get(raw);
    const unpadded = raw.replace(/^0+/, '');
    if (unpadded && _customersCache.byMeter.has(unpadded)) return _customersCache.byMeter.get(unpadded);
    if (unpadded && _customersCache.byCode.has(unpadded)) return _customersCache.byCode.get(unpadded);
    if (_customersCache.byAccountId.has(raw)) return _customersCache.byAccountId.get(raw);
    const found = _customersCache.items.find((it) => {
        const m = String(it.meterNumber || '').trim();
        const c = String(it.code || '').trim();
        const nid = String(it.nationalId || '').trim();
        const ref = String(it.accountNumberReferenceCustomer || it.accountRefrence || '').trim();
        return (
            m === raw ||
            (unpadded && m.replace(/^0+/, '') === unpadded) ||
            c === raw ||
            (unpadded && c.replace(/^0+/, '') === unpadded) ||
            (nid && nid !== '-' && nid === raw) ||
            (ref && ref === raw)
        );
    });
    return found || null;
}

let _tariffsMapCache = { ts: 0, byId: new Map(), byTypeId: new Map(), inFlight: null };
const MAASARA_TARIFFS_TTL_MS = 60 * 60 * 1000;

async function getMaasaraTariffsMap() {
    if (_tariffsMapCache.byId.size > 0 && (Date.now() - _tariffsMapCache.ts) < MAASARA_TARIFFS_TTL_MS) {
        return _tariffsMapCache;
    }
    if (_tariffsMapCache.inFlight) return await _tariffsMapCache.inFlight;

    _tariffsMapCache.inFlight = (async () => {
        try {
            const res = await maasaraApi('POST', '/Tariff/GetAllTariffByTariffType', { Page: 1, ItemsPerPage: '200' }, { timeoutMs: 12000 });
            const items = Array.isArray(res?.data?.Items) ? res.data.Items : [];
            if (items.length > 0) {
                const byId = new Map();
                const byTypeId = new Map();
                for (const t of items) {
                    if (!t) continue;
                    if (t.Id != null) byId.set(Number(t.Id), t);
                    if (t.TariffTypeId != null) byTypeId.set(Number(t.TariffTypeId), t);
                }
                _tariffsMapCache = { ts: Date.now(), byId, byTypeId, inFlight: null };
            }
        } catch (e) {}
        _tariffsMapCache.inFlight = null;
        return _tariffsMapCache;
    })();

    return await _tariffsMapCache.inFlight;
}

/**
 * Compute numeric electricity consumption slice (1..7) from Maasara TariffSteps + monthly consumption.
 * Replaces raw latestReading.TariffId DB PK (e.g. 49/93) which was wrongly shown as slice number.
 */
function computeMaasaraSliceNumber(acc, latestReading, latestCons, tariffCache) {
    const explicitSlice = latestReading?.SliceNo ?? latestReading?.CurrentSlice ?? latestReading?.SliceNumber;
    if (explicitSlice != null && Number(explicitSlice) >= 1 && Number(explicitSlice) <= 10) {
        return Number(explicitSlice);
    }

    const tariffObj = (acc?.Tariff && Array.isArray(acc.Tariff.TariffSteps) && acc.Tariff.TariffSteps.length > 0)
        ? acc.Tariff
        : (tariffCache?.byId?.get(Number(acc?.TariffId || acc?.Tariff?.Id || 0))
            || tariffCache?.byTypeId?.get(Number(acc?.TariffTypeId || acc?.Tariff?.TariffTypeId || 0))
            || tariffCache?.byId?.get(Number(latestReading?.TariffId || 0))
            || null);

    const rawSteps = Array.isArray(tariffObj?.TariffSteps) ? tariffObj.TariffSteps : [];
    if (rawSteps.length === 0) {
        return 1;
    }

    const steps = [...rawSteps].sort((a, b) => Number(a.From ?? 0) - Number(b.From ?? 0));
    const monthlyKwh = Number(latestCons?.Value ?? 0);
    if (!Number.isFinite(monthlyKwh) || monthlyKwh <= 0 || steps.length === 1) {
        return 1;
    }

    for (let i = 0; i < steps.length; i++) {
        const from = Number(steps[i].From ?? 0);
        const to = Number(steps[i].To ?? 99999999);
        if (monthlyKwh <= to && monthlyKwh >= from) {
            return i + 1;
        }
        if (monthlyKwh < from) {
            return Math.max(1, i + 1);
        }
    }
    return steps.length;
}

function getMaasaraCustomersCached() {
    ensureCustomersCacheLoaded();
    return {
        total: _customersCache.items.length,
        syncedAt: _customersCache.syncedAt || null,
        items: _customersCache.items
    };
}

function updateCachedMaasaraSequence(idOrTerm, chargeSequence, chargeSequenceOnMeter, totalRechargeAmount = null) {
    ensureCustomersCacheLoaded();
    const q = String(idOrTerm || '').trim();
    const accId = extractMaasaraAccountId(q);
    let updated = 0;
    for (const item of _customersCache.items) {
        if (!item) continue;
        const match = (accId && String(item.maasaraAccountId) === String(accId))
            || (q && (String(item.id) === q || String(item.code).trim() === q || String(item.meterNumber).trim() === q));
        if (match) {
            if (chargeSequence != null) item.chargeSequence = Number(chargeSequence);
            if (chargeSequenceOnMeter != null) {
                item.chargeSequenceOnMeter = Number(chargeSequenceOnMeter);
                item.meterChargeSequence = Number(chargeSequenceOnMeter);
                item.sequenceOnMeter = Number(chargeSequenceOnMeter);
            }
            if (totalRechargeAmount != null && totalRechargeAmount !== '') {
                item.totalRechargeAmount = Number(totalRechargeAmount);
                item.totalSystemCharges = Number(totalRechargeAmount);
            }
            updated++;
        }
    }
    if (updated > 0) {
        rebuildCustomersIndex();
        flushCustomersCache();
    }
    invalidateMaasaraAccountCache(accId || q);
    return updated;
}

/**
 * Retrieve last order & canceled-order correction details for a Maasara account.
 * Mirrors /Card/ManageLastOrder -> GetLastCanceledOrder & GetLastChargeTransaction.
 */
async function getMaasaraCanceledOrderInfo(idOrTerm) {
    await ensureSession();
    const resolvedId = await resolveMaasaraAccountId(idOrTerm);
    const accId = extractMaasaraAccountId(resolvedId) || resolvedId;
    if (!accId) {
        return { success: false, message: 'لم يتم العثور على حساب المشترك بالنظام' };
    }

    const termClean = String(idOrTerm || '').trim();
    const [canceledRes, lastTxRes, fullRes, searchCancelRes, orderConfRes] = await Promise.all([
        maasaraApi('GET', `/Customer/GetLastCanceledOrder/${encodeURIComponent(accId)}`).catch(() => null),
        maasaraApi('GET', `/Customer/GetLastChargeTransaction/${encodeURIComponent(accId)}`).catch(() => null),
        getMaasaraCustomerFull(termClean || accId).catch(() => null),
        termClean
            ? maasaraApi('GET', `/Customer/GetAllCustomersWithTypeFilterCanceledOrder?filter=${encodeURIComponent(termClean)}&typeFilter=1`).catch(() => null)
            : Promise.resolve(null),
        maasaraApi('GET', `/Order/GetOrderConfirmation/${encodeURIComponent(accId)}`).catch(() => null)
    ]);

    const cData = canceledRes?.data || {};
    const lData = lastTxRes?.data || {};
    const latestCanceled = cData.latestTransaction || null;
    const latestTx = lData.latestTransaction || latestCanceled || null;
    const cust = fullRes?.customer || findCachedMaasaraMatch(termClean || accId) || {};
    const pickPositive = (a, b, fallback = 0) => {
        if (a != null && Number(a) > 0) return Number(a);
        if (b != null && Number(b) > 0) return Number(b);
        return a != null ? Number(a) : (b != null ? Number(b) : fallback);
    };

    return {
        success: true,
        source: 'maasara',
        accountId: accId,
        customer: cust,
        latestCanceledOrder: latestCanceled,
        latestTransaction: latestTx,
        isLastOrderCanceled: Boolean(latestCanceled?.IsDeleted || latestTx?.IsDeleted),
        orderConfirmations: Array.isArray(orderConfRes?.data) ? orderConfRes.data : [],
        accountDebits: Array.isArray(cData.AccountDebits) ? cData.AccountDebits : [],
        canceledSearchMatches: Array.isArray(searchCancelRes?.data) ? searchCancelRes.data : [],
        orderSequenceOnSystem: pickPositive(cust.chargeSequence, lData.OrderSequenceOnSystem),
        orderSequenceOnMeter: pickPositive(cust.chargeSequenceOnMeter ?? cust.meterChargeSequence, lData.OrderSequenceOnMeter),
        totalAmountOnSystem: pickPositive(cust.totalRechargeAmount ?? cust.totalSystemCharges, lData.TotalAmountOnSystem),
        totalAmountOnMeter: pickPositive(cust.totalMeterRechargeAmount ?? cust.totalMeterCharges, lData.TotalAmountOnMeter)
    };
}

/**
 * Write Last Recharge onto physical smart card without skipping (matching CancelRechargeCtrl.$scope.writeLastRecharge):
 * 1) Read card -> { Data: meterPayload }
 * 2) CheckCardIsTheSame + GetOrderByReadCard
 * 3) POST /Order/GetLastOrderEncryptedDataWithOutSkip
 * 4) Write cryptogram onto smart card via UCS
 */
async function writeMaasaraLastRechargeOnCard(params = {}) {
    await ensureSession();
    const target = params.accountId || params.id || params.customerId || params.meterNumber || params.code;
    const resolvedId = target ? await resolveMaasaraAccountId(target) : null;
    let accId = extractMaasaraAccountId(resolvedId || target) || null;

    const cardRead = await readMaasaraCardViaUcs({ expectedType: 'client', allowEmpty: false }).catch((e) => ({ success: false, message: e.message }));
    if (!cardRead || !cardRead.success || !cardRead.meterPayload) {
        return {
            success: false,
            source: 'maasara',
            message: cardRead?.message || 'يرجى وضع كارت المشترك على القارئ لكتابة آخر شحنة.'
        };
    }

    const meterPayload = cardRead.meterPayload;
    const genType = cardRead.generationType || 'g1';
    const readerInput = { Data: meterPayload };

    let cardMeterSerial = '';
    try {
        const tagRes = await maasaraApi('POST', '/Order/GetTagValueByName', { CardData: meterPayload, TagName: 'meterId' });
        if (tagRes?.ok && tagRes.data) cardMeterSerial = String(tagRes.data).trim();
    } catch (_) {}

    if (!accId && cardMeterSerial) {
        const resAcc = await resolveMaasaraAccountId(cardMeterSerial).catch(() => null);
        accId = extractMaasaraAccountId(resAcc) || null;
    }

    const full = accId ? await getMaasaraCustomerFull(`MAASARA-${accId}`).catch(() => null) : null;
    const custCode = params.code || full?.customer?.code || '';
    const serialNo = params.meterNumber || full?.customer?.meterNumber || cardMeterSerial;

    if (serialNo && custCode) {
        const chkSame = await maasaraApi('POST', '/Search/CheckCardIsTheSame', {
            Data: meterPayload,
            SerialNumber: serialNo,
            CustomerCode: custCode
        }).catch(() => null);
        if (chkSame && chkSame.ok && chkSame.data === false) {
            return {
                success: false,
                source: 'maasara',
                message: 'الكارت الموضوع على القارئ لا يطابق المشترك أو العداد المحدد.'
            };
        }
    }

    const ordRead = await maasaraApi('POST', '/Order/GetOrderByReadCard', readerInput).catch(() => null);
    if (ordRead?.ok && ordRead.data) {
        const ordMeter = ordRead.data?.Account?.Meter?.SerialNumber;
        if (serialNo && ordMeter && String(ordMeter).replace(/^0+/, '') !== String(serialNo).replace(/^0+/, '')) {
            return { success: false, source: 'maasara', message: 'الكارت غير صحيح.' };
        }
        const meterSeq = Number(full?.customer?.chargeSequenceOnMeter ?? full?.raw?.Meter?.OrderSequence ?? 0);
        const ordSeq = Number(ordRead.data?.OrderSequence ?? 0);
        if (meterSeq > 0 && ordSeq > 0 && meterSeq === ordSeq && !params.forceRewrite) {
            return { success: false, source: 'maasara', message: 'هذه الشحنة مكتوبة علي الكارت بالفعل' };
        }
    }

    const encRes = await maasaraApi('POST', '/Order/GetLastOrderEncryptedDataWithOutSkip', readerInput);
    const cardToken = typeof encRes?.data === 'string'
        ? encRes.data
        : (encRes?.data?.CardData || encRes?.data?.CardToken || encRes?.data?.Result || '');
    if (!encRes?.ok || !cardToken) {
        return {
            success: false,
            source: 'maasara',
            message: encRes?.message || 'تعذر الحصول على بيانات آخر شحنة المشفرة من المعصرة'
        };
    }

    const phys = await writeMaasaraCardViaUcs({
        cardData: cardToken,
        cardType: 1,
        detectGenerationType: genType,
        isReplaceCard: false,
        customerCode: custCode
    });
    if (!phys || !phys.success) {
        return {
            success: false,
            source: 'maasara',
            message: 'تعذرت كتابة آخر شحنة على الشريحة: ' + (phys?.message || '')
        };
    }

    const orderId = params.orderId || ordRead?.data?.Id;
    if (orderId) {
        await maasaraApi('GET', `/Order/UpdateOrderIsWrittenOnCard/?orderId=${encodeURIComponent(orderId)}&isWrittenOnCard=true`).catch(() => null);
    }
    if (accId) invalidateMaasaraAccountCache(accId);

    return {
        success: true,
        source: 'maasara',
        action: 'write_last_recharge',
        physicalWrite: phys,
        message: 'تم الكتابة على الكارت بنجاح (آخر شحنة على الشريحة) ✓'
    };
}

/**
 * Execute Maasara charge correction action (/Card/RollBackCanceledOrder, /Order/FixOrderAmount,
 * /Order/CorrectOrderAmount, /Order/UpdateLastOrderToNotCancel, /Order/UpdateLastOrderToCancel,
 * /Order/EditRechargeInvaildWriteReverese, /Recharge/CancelOrder, /Order/GetLastOrderEncryptedDataWithOutSkip).
 */
async function correctMaasaraCanceledOrder(params = {}) {
    await ensureSession();
    const action = String(params.action || 'rollback').trim();
    const target = params.accountId || params.id || params.meterNumber || params.code;
    const resolvedId = target ? await resolveMaasaraAccountId(target) : null;
    const accId = extractMaasaraAccountId(resolvedId || target) || null;

    if (action === 'fix_amount') {
        const orderId = params.orderId || params.Id;
        if (!orderId) return { success: false, message: 'رقم العملية (Order ID) مطلوب لإصلاح المبلغ' };
        const res = await maasaraApi('GET', `/Order/FixOrderAmount/${encodeURIComponent(orderId)}`);
        if (accId) invalidateMaasaraAccountCache(accId);
        return {
            success: !!res.ok,
            source: 'maasara',
            action,
            data: res.data,
            message: res.ok ? 'تم إصلاح وتأكيد قيمة الشحنة بالنظام بنجاح.' : (res.message || 'تعذر إصلاح قيمة الشحنة')
        };
    }

    if (action === 'correct_amount') {
        // Match Maasara OrderCtrl: read card -> GetOrderByReadCard -> CorrectOrderAmount -> write card via UCS
        let orderId = params.orderId || params.Id || null;
        let cardRead = null;
        let totalDeduction = Number(params.totalDeduction ?? 0);
        let genType = params.generationType || 'g1';
        let custCode = params.code || '';

        if (!params.skipCardWrite) {
            cardRead = await readMaasaraCardViaUcs({ expectedType: 'client', allowEmpty: false }).catch((e) => ({ success: false, message: e.message }));
            if (!cardRead || !cardRead.success || !cardRead.meterPayload) {
                return {
                    success: false,
                    source: 'maasara',
                    action,
                    message: cardRead?.message || 'يرجى وضع كارت المشترك على القارئ لتصحيح مبلغ الشحنة وكتابته على الكارت.'
                };
            }
            genType = cardRead.generationType || genType;
            const ordRead = await maasaraApi('POST', '/Order/GetOrderByReadCard', { Data: cardRead.meterPayload }).catch(() => null);
            if (ordRead?.ok && ordRead.data) {
                if (ordRead.data.Id) orderId = ordRead.data.Id;
                const d = ordRead.data;
                if (params.totalDeduction == null || params.totalDeduction === '') {
                    totalDeduction = Number(d.FeesAmount || 0) + Number(d.DebitAmount || 0) + Number(d.AccountTamperFees || 0);
                }
                if (d.Account?.CustomerCode) custCode = d.Account.CustomerCode;
            }
        }

        const totalAmount = Number(params.totalAmount ?? params.TotalAmount ?? 0);
        const confirmAmount = Number(params.confirmAmount ?? params.ConfirmAmount ?? totalAmount);
        const netAmount = params.netAmount != null ? Number(params.netAmount) : Math.max(0, totalAmount - totalDeduction);
        if (!orderId || totalAmount <= 0) {
            return { success: false, source: 'maasara', action, message: 'بيانات الشحنة والمبلغ المصحح مطلوبة' };
        }

        const payload = {
            Id: orderId,
            TotalAmount: totalAmount,
            ConfirmAmount: confirmAmount,
            NetAmount: netAmount
        };
        const res = await maasaraApi('POST', '/Order/CorrectOrderAmount', payload);
        const cardPayload = typeof res.data === 'string' ? res.data : (res.data?.CardData || res.data?.Result || null);
        if (!res.ok) {
            return {
                success: false,
                source: 'maasara',
                action,
                data: res.data,
                message: res.message || 'تعذر تصحيح مبلغ الشحنة'
            };
        }

        let phys = null;
        if (cardPayload && !params.skipCardWrite) {
            phys = await writeMaasaraCardViaUcs({
                cardData: cardPayload,
                cardType: 1,
                detectGenerationType: genType,
                isReplaceCard: false,
                customerCode: custCode
            });
            if (!phys || !phys.success) {
                return {
                    success: false,
                    source: 'maasara',
                    action,
                    cardPayload,
                    message: 'تم تصحيح القيمة بالسيرفر لكن تعذرت الكتابة على الشريحة: ' + (phys?.message || '')
                };
            }
        }

        if (accId) invalidateMaasaraAccountCache(accId);
        return {
            success: true,
            source: 'maasara',
            action,
            cardPayload,
            physicalWrite: phys,
            data: res.data,
            message: phys ? 'تم تصحيح مبلغ الشحنة وكتابته على الكارت بنجاح ✓' : 'تم تصحيح مبلغ الشحنة بنجاح.'
        };
    }

    if (action === 'write_last_recharge') {
        return await writeMaasaraLastRechargeOnCard(Object.assign({}, params, { accountId: accId }));
    }

    if (action === 'not_cancel' || action === 'cancel_status' || action === 'reverse_invalid_write') {
        if (!accId) return { success: false, message: 'معرف المشترك مطلوب لتحديث حالة الشحنة' };
        const pathMap = {
            not_cancel: `/Order/UpdateLastOrderToNotCancel/${encodeURIComponent(accId)}`,
            cancel_status: `/Order/UpdateLastOrderToCancel/${encodeURIComponent(accId)}`,
            reverse_invalid_write: `/Order/EditRechargeInvaildWriteReverese/${encodeURIComponent(accId)}`
        };
        const res = await maasaraApi('GET', pathMap[action]);
        invalidateMaasaraAccountCache(accId);
        return {
            success: !!res.ok,
            source: 'maasara',
            action,
            data: res.data,
            message: res.ok ? 'تم تحديث حالة آخر شحنة بنجاح.' : (res.message || 'تعذر تحديث حالة الشحنة')
        };
    }

    if (action === 'cancel_with_card' || action === 'cancel_recharge') {
        return await cancelMaasaraLastRecharge(Object.assign({}, params, { withCard: true, accountId: accId }));
    }

    if (action === 'cancel_without_card' || action === 'cancel_order') {
        if (!params.orderId && !params.Id && accId) {
            const txRes = await maasaraApi('GET', `/Customer/GetLastChargeTransaction/${encodeURIComponent(accId)}`).catch(() => null);
            const lt = txRes?.data?.latestTransaction || null;
            if (lt && (lt.Id || lt.OrderId)) {
                if (lt.IsWrittenOnCard && action === 'cancel_without_card') {
                    const updRes = await maasaraApi('GET', `/Order/UpdateLastOrderToCancel/${encodeURIComponent(accId)}`);
                    if (updRes.ok) {
                        invalidateMaasaraAccountCache(accId);
                        return {
                            success: true,
                            source: 'maasara',
                            action,
                            data: updRes.data,
                            newChargeSequence: Math.max(0, Number(lt.OrderSequence || 1) - 1),
                            message: 'تم تحويل حالة آخر شحنة إلى ملغاة بنجاح. لإلغاء الشحنة من الكارت الفعلي يرجى استخدام زر "إلغاء آخر شحنة بالكارت".'
                        };
                    }
                }
                params.orderId = lt.Id || lt.OrderId;
            }
        }
        const orderId = params.orderId || params.Id;
        if (!orderId) return { success: false, message: 'لا توجد شحنة معلقة (Order ID) قابلة للإلغاء بدون كارت؛ إذا كانت الشحنة مكتوبة على الكارت يرجى الإلغاء بالكارت.' };
        const res = await maasaraApi('GET', `/Recharge/CancelOrder/${encodeURIComponent(orderId)}`);
        if (accId) invalidateMaasaraAccountCache(accId);
        return {
            success: !!res.ok,
            source: 'maasara',
            action,
            data: res.data,
            message: res.ok ? 'تم إلغاء الشحنة بنجاح.' : (res.message || 'تعذر إلغاء الشحنة (تأكد من وضع الكارت إن كانت الشحنة مكتوبة على الشريحة)')
        };
    }

    // Default: rollback canceled order (POST /Card/RollBackCanceledOrder — matching CardCtrl.$scope.saveRetrivedCanceldOrder)
    if (!accId) return { success: false, message: 'لم يتم العثور على حساب المشترك بالنظام' };
    let latestTx = params.latestTransaction;
    if (!latestTx) {
        const cRes = await maasaraApi('GET', `/Customer/GetLastCanceledOrder/${encodeURIComponent(accId)}`);
        latestTx = cRes?.data?.latestTransaction || null;
    }
    if (!latestTx) {
        return { success: false, message: 'لا توجد شحنة ملغاة أو معلقة للاسترجاع لهذا المشترك.' };
    }
    if (latestTx.IsDeleted === false && !params.forceRollback) {
        return { success: false, message: 'لا يوجد شحنة لتصحيحها حيث أن آخر شحنة ليست ملغاة.' };
    }

    const txPayload = Object.assign({}, latestTx);
    txPayload.RollBackWithoutDebit = false;
    const fcrnVal = String(params.fcrn || params.FCRN || '').trim();
    const isElectronicSrc = String(txPayload.OrderSource) === '4' || String(txPayload.OrderSource) === '3';
    if (Number(params.createCardType) === 2 && isElectronicSrc) {
        if (!fcrnVal) {
            return { success: false, message: 'برجاء إدخال الرقم المرجعي للشحنة السابقة من إيصال الشحن.' };
        }
        if (String(txPayload.OrderSource) === '4' && txPayload.FawryFCRN && fcrnVal !== String(txPayload.FawryFCRN)) {
            return { success: false, message: 'الرقم المرجعي لفوري غير صحيح يرجى المحاولة مرة أخرى.' };
        }
        if (String(txPayload.OrderSource) === '3' && txPayload.EFinanceOrderId && fcrnVal !== String(txPayload.EFinanceOrderId)) {
            return { success: false, message: 'الرقم المرجعي لنقطة الدفع غير صحيح يرجى المحاولة مرة أخرى.' };
        }
        txPayload.RollBackWithoutDebit = true;
    } else if (params.rollBackWithoutDebit === true) {
        txPayload.RollBackWithoutDebit = true;
    }
    if (params.createCardType != null) {
        txPayload.CreateCardType = Number(params.createCardType);
    }

    const rbRes = await maasaraApi('POST', '/Card/RollBackCanceledOrder', txPayload);
    invalidateMaasaraAccountCache(accId);
    return {
        success: !!rbRes.ok,
        source: 'maasara',
        action: 'rollback',
        data: rbRes.data,
        message: rbRes.ok ? 'تم استرجاع / تصحيح الشحنة الملغاة بنجاح ✓' : (rbRes.message || 'تعذر استرجاع الشحنة الملغاة')
    };
}

/**
 * Fetch dropdowns matching Maasara /Reports/CustomersRechargesForOrderSequance1
 */
async function getMaasaraSequenceDropdowns() {
    await ensureSession();
    const [sections, tariffs, meters, customerTypes, buildings, purposes] = await Promise.all([
        maasaraApi('GET', '/Contract/GetAllSections').catch(() => null),
        maasaraApi('GET', '/TariffType/GetAllTariffTypes').catch(() => null),
        maasaraApi('GET', '/Meter/GetAllMeterTypes').catch(() => null),
        maasaraApi('GET', '/Contract/GetAllCustomerTypes').catch(() => null),
        maasaraApi('GET', '/Contract/GetAllBuildingTypes').catch(() => null),
        maasaraApi('GET', '/Contract/GetAllPurposeOUses').catch(() => null)
    ]);
    return {
        success: true,
        sections: Array.isArray(sections?.data) ? sections.data : [],
        tariffTypes: Array.isArray(tariffs?.data) ? tariffs.data : [],
        meterTypes: Array.isArray(meters?.data) ? meters.data : [],
        customerTypes: Array.isArray(customerTypes?.data) ? customerTypes.data : [],
        buildingTypes: Array.isArray(buildings?.data) ? buildings.data : [],
        purposesOfUse: Array.isArray(purposes?.data) ? purposes.data : []
    };
}

/**
 * Fetch engineering departments for a Maasara section
 */
async function getMaasaraEngineeringBySection(sectionCodeOrId) {
    await ensureSession();
    const val = String(sectionCodeOrId || '').trim();
    if (!val || val === '0') return { success: true, data: [] };
    let res = await maasaraApi('GET', `/Contract/GetAllEngineeringBySectionCode/${encodeURIComponent(val)}`).catch(() => null);
    if (!res?.ok || !Array.isArray(res.data) || res.data.length === 0) {
        res = await maasaraApi('GET', `/Contract/GetAllEngineeringBySectionId/${encodeURIComponent(val)}`).catch(() => null);
    }
    return {
        success: true,
        data: Array.isArray(res?.data) ? res.data : []
    };
}

/**
 * Toggle Maasara Account Suspend / Active directly from Sequence1 / Account list
 */
async function toggleMaasaraAccountSuspend({ accountId, suspend = true, blockReason = '' } = {}) {
    await ensureSession();
    const accId = extractMaasaraAccountId(accountId) || accountId;
    if (!accId) return { success: false, message: 'معرف الحساب مطلوب' };
    if (suspend) {
        if (!String(blockReason || '').trim()) {
            return { success: false, message: 'برجاء إدخال سبب الحظر / الإيقاف' };
        }
        const res = await maasaraApi('GET', `/Contract/AccountSuspend/?accountId=${encodeURIComponent(accId)}&blockReason=${encodeURIComponent(blockReason)}`);
        invalidateMaasaraAccountCache(accId);
        return { success: !!res.ok, data: res.data, message: res.ok ? 'تم إيقاف الحساب بنجاح ✓' : (res.message || 'تعذر إيقاف الحساب') };
    }
    const res = await maasaraApi('GET', `/Contract/AccountActive/${encodeURIComponent(accId)}`);
    invalidateMaasaraAccountCache(accId);
    return { success: !!res.ok, data: res.data, message: res.ok ? 'تم تفعيل الحساب بنجاح ✓' : (res.message || 'تعذر تفعيل الحساب') };
}

/**
 * Fetch Order Sequence 1 report from Maasara matching ReportRechargeOrderSequenceCtrl:
 * POST /Contract/GetAllCustomersRechargeForOrderSequance1Report
 */
async function getMaasaraOrderSequenceReport(filters = {}) {
    await ensureSession();
    const qVal = String(filters.searchQuery || filters.searchText || filters.q || '').trim();
    const payload = {
        Page: Math.max(1, Number(filters.page) || 1),
        Sort: String(filters.sort || ''),
        IsDesc: filters.isDesc !== undefined ? Boolean(filters.isDesc) : true,
        ItemsPerPage: String(filters.itemsPerPage || 50),
        SearchType: String(filters.searchType || '1')
    };
    if (qVal) {
        payload.SearchQuery = qVal;
        payload.SearchText = qVal;
    }
    if (filters.fromDate) payload.FromDate = String(filters.fromDate);
    if (filters.toDate) payload.ToDate = String(filters.toDate);
    if (filters.orderSequence !== undefined && filters.orderSequence !== null && String(filters.orderSequence).trim() !== '') {
        payload.OrderSequence = String(filters.orderSequence).trim();
    }
    if (filters.sectorNo && String(filters.sectorNo) !== '0') payload.SectorNo = Number(filters.sectorNo) || filters.sectorNo;
    if (filters.departmentNo && String(filters.departmentNo) !== '0') payload.DepartmentNo = Number(filters.departmentNo) || filters.departmentNo;
    if (filters.regionNo) payload.RegionNo = filters.regionNo;
    if (filters.dailyNo) payload.DailyNo = filters.dailyNo;
    if (filters.meterType) payload.MeterType = Number(filters.meterType) || filters.meterType;
    if (filters.tariffType) payload.TariffType = Number(filters.tariffType) || filters.tariffType;
    if (filters.buildingType) payload.BuildingType = Number(filters.buildingType) || filters.buildingType;
    if (filters.customerType) payload.CustomerType = Number(filters.customerType) || filters.customerType;
    if (filters.issmallcustomer) payload.Issmallcustomer = Number(filters.issmallcustomer);
    if (filters.purposeOfUse) payload.PurposeOfUse = Number(filters.purposeOfUse) || filters.purposeOfUse;
    if (filters.isInitialBalanceRemoved) payload.IsInitialBalanceRemoved = Number(filters.isInitialBalanceRemoved);

    const res = await maasaraApi('POST', '/Contract/GetAllCustomersRechargeForOrderSequance1Report', payload, { timeoutMs: 25000 });
    if (!res.ok || !res.data) {
        return { success: false, message: res.message || 'تعذر جلب تقرير تسلسل الشحنات من السيرفر', items: [], totalCount: 0 };
    }

    const rawItems = Array.isArray(res.data.Items) ? res.data.Items : [];
    const items = rawItems.map((it) => {
        const total = Number(it.TotalAmount ?? 0);
        const advAndPull = Number(it.TotalDue ?? 0) + Number(it.TotalPullRecharge ?? 0);
        const others = Number(it.TotalCheque ?? 0) + Number(it.TotalEPaymentPermission ?? 0) + Number(it.TotalMFP ?? 0);
        const cashVal = Number((total - (advAndPull + others)).toFixed(3));
        return {
            accountId: it.Id || it.AccountId || null,
            orderId: it.orderID || it.OrderId || null,
            customerCode: it.CustomerCode || '-',
            customerName: it.Name || it.CustomerCodyName || it.CustomerCode || '-',
            meterNumber: it.SerialNumber || '-',
            tariffType: it.TariffType || '-',
            rechargeKind: it.IsInitialBalanceRemoved || '-',
            orderCreator: it.OrderCreator || '-',
            workOrderEmployee: it.PrintWorkOrderEployeeName || '-',
            transactionDate: it.TransactionDate || '',
            totalAmount: total,
            cashAmount: cashVal,
            advanceAndPull: advAndPull,
            othersAmount: others,
            debitAmount: Number(it.DebitAmount ?? 0),
            stampSupply: Number(it.StampSupply ?? 0),
            developmentFee: Number(it.DevelopmentFee ?? 0),
            feesAmount: Number(it.FeesAmount ?? 0),
            accountTamperFees: Number(it.AccountTamperFees ?? 0),
            netAmount: Number(it.NetAmount ?? 0),
            orderSequence: it.OrderSequence != null ? String(it.OrderSequence) : '-',
            statusRecharge: it.StatusRecharge || '-',
            orderSource: it.OrderSource || '-',
            department: it.Department || '-',
            isBlocked: Boolean(it.IsBlocked)
        };
    });

    return {
        success: true,
        source: 'maasara',
        items,
        totalCount: Number(res.data.ItemsCount ?? items.length),
        totals: res.data.totalsRessultSum || {}
    };
}

/**
 * Full Maasara Charge Cancellation matching CancelRechargeCtrl.$scope.cancelRecharge:
 * 1) Read smart card via UCS (meterPayload, generationType)
 * 2) Validate with Search/CheckCardIsTheSame & Order/GetOrderByReadCard
 * 3) Validate eligibility with POST /Recharge/ValidateCancelLastOrder { Data: meterPayload }
 * 4) Fetch revert card cryptogram POST /Order/GetLastOrderEncryptedData { Data: meterPayload }
 * 5) Write revert payload onto smart card via UCS (cardType: 1, detectGenerationType: generationType)
 * 6) Confirm cancel on Maasara DB via POST /Recharge/CancelRecharge { Data: meterPayload }
 */
async function cancelMaasaraLastRecharge(params = {}) {
    await ensureSession();
    const target = params.accountId || params.id || params.customerId || params.meterNumber || params.code;
    const resolvedId = target ? await resolveMaasaraAccountId(target) : null;
    let accId = extractMaasaraAccountId(resolvedId || target) || null;

    if (params.withCard === false) {
        return await correctMaasaraCanceledOrder(Object.assign({}, params, { action: 'cancel_without_card', accountId: accId }));
    }

    // 1. Read physical card via UCS
    const cardRead = await readMaasaraCardViaUcs({ expectedType: 'client', allowEmpty: false }).catch((e) => ({ success: false, message: e.message }));
    if (!cardRead || !cardRead.success || !cardRead.meterPayload) {
        return {
            success: false,
            source: 'maasara',
            message: cardRead?.message || 'يرجى وضع كارت المشترك على القارئ أولاً لإتمام إلغاء الشحنة بالكارت.'
        };
    }

    const meterPayload = cardRead.meterPayload;
    const genType = cardRead.generationType || 'g1';

    // Extract meterSerial from card payload to cross-check or resolve account
    let cardMeterSerial = '';
    try {
        const tagRes = await maasaraApi('POST', '/Order/GetTagValueByName', { CardData: meterPayload, TagName: 'meterId' });
        if (tagRes?.ok && tagRes.data) cardMeterSerial = String(tagRes.data).trim();
    } catch (_) {}

    if (!accId && cardMeterSerial) {
        const resAcc = await resolveMaasaraAccountId(cardMeterSerial).catch(() => null);
        accId = extractMaasaraAccountId(resAcc) || null;
    }

    const full = accId ? await getMaasaraCustomerFull(`MAASARA-${accId}`).catch(() => null) : null;
    const expectedMeter = params.meterNumber || full?.customer?.meterNumber || cardMeterSerial;
    const custCode = params.code || full?.customer?.code || '';

    if (params.meterNumber && cardMeterSerial && String(params.meterNumber).replace(/^0+/, '') !== cardMeterSerial.replace(/^0+/, '')) {
        return {
            success: false,
            source: 'maasara',
            message: `الكارت الموضوع على القارئ يخص عداد رقم (${cardMeterSerial}) وليس العداد المطلوب (${params.meterNumber}).`
        };
    }

    const readerInput = { Data: meterPayload };

    // Verify card belongs to account (exact CancelRechargeCtrl checkCardIsTheSame + getOrderByReadCard)
    if (expectedMeter && custCode) {
        const chkSame = await maasaraApi('POST', '/Search/CheckCardIsTheSame', {
            Data: meterPayload,
            SerialNumber: expectedMeter,
            CustomerCode: custCode
        }).catch(() => null);
        if (chkSame && chkSame.ok && chkSame.data === false) {
            return {
                success: false,
                source: 'maasara',
                message: 'الكارت الموضوع على القارئ لا يطابق هذا المشترك.'
            };
        }
    }

    const ordRead = await maasaraApi('POST', '/Order/GetOrderByReadCard', readerInput).catch(() => null);
    if (ordRead?.ok && ordRead.data?.Account?.Meter?.SerialNumber && expectedMeter) {
        if (String(ordRead.data.Account.Meter.SerialNumber).replace(/^0+/, '') !== String(expectedMeter).replace(/^0+/, '')) {
            return { success: false, source: 'maasara', message: 'الكارت غير صحيح.' };
        }
    }

    // 2. Validate Cancel Last Order eligibility
    const valRes = await maasaraApi('POST', '/Recharge/ValidateCancelLastOrder', readerInput);
    if (!valRes.ok) {
        return {
            success: false,
            source: 'maasara',
            message: valRes.message || 'لا يمكن إلغاء آخر شحنة لهذا المشترك وفق قواعد المنظومة (قد تكون الشحنة أُدخلت للعداد بالفعل أو مر الوقت المسموح).'
        };
    }

    // 3. Get encrypted revert payload from Maasara
    const encRes = await maasaraApi('POST', '/Order/GetLastOrderEncryptedData', readerInput);
    const cardToken = typeof encRes?.data === 'string'
        ? encRes.data
        : (encRes?.data?.CardData || encRes?.data?.CardToken || encRes?.data?.Result || '');
    if (!encRes?.ok || !cardToken) {
        return {
            success: false,
            source: 'maasara',
            message: encRes?.message || 'تعذر الحصول على بيانات استرجاع الشحنة لكتابتها على الكارت.'
        };
    }

    // 4. Write revert payload onto smart card via UCS
    const phys = await writeMaasaraCardViaUcs({
        cardData: cardToken,
        cardType: 1,
        detectGenerationType: genType,
        isReplaceCard: false,
        customerCode: custCode
    });
    if (!phys || !phys.success) {
        return {
            success: false,
            source: 'maasara',
            message: 'تعذرت الكتابة على الشريحة لإلغاء الشحنة: ' + (phys?.message || 'تأكد من ثبات الكارت على القارئ')
        };
    }

    // 5. Commit cancel on Maasara server (exact readerInput matching CancelRechargeCtrl)
    const cancelRes = await maasaraApi('POST', '/Recharge/CancelRecharge', readerInput);
    if (accId) invalidateMaasaraAccountCache(accId);

    const afterTx = accId ? await maasaraApi('GET', `/Customer/GetLastChargeTransaction/${encodeURIComponent(accId)}`).catch(() => null) : null;
    const newSeq = afterTx?.data?.OrderSequenceOnSystem ?? afterTx?.data?.latestTransaction?.OrderSequence ?? 1;

    return {
        success: !!cancelRes.ok,
        source: 'maasara',
        action: 'cancel_with_card',
        newChargeSequence: Number(newSeq),
        data: {
            accountId: accId,
            meterNumber: cardMeterSerial || params.meterNumber || '-',
            newChargeSequence: Number(newSeq),
            cancelResult: cancelRes.data
        },
        message: cancelRes.ok
            ? 'تم إلغاء آخر شحنة وكتابة البيانات على الشريحة واعتماد الإلغاء بالمنظومة بنجاح ✓'
            : (cancelRes.message || 'تمت الكتابة على الشريحة ولكن تعذر تأكيد الإلغاء على الخادم')
    };
}

async function decrementMaasaraOrderSequence(idOrTerm, opts = {}) {
    await ensureSession();
    const resolvedId = await resolveMaasaraAccountId(idOrTerm);
    const accId = extractMaasaraAccountId(resolvedId) || resolvedId;
    if (!accId) {
        return { success: false, message: 'لم يتم العثور على حساب المشترك في المعصرة' };
    }

    const beforeTx = await maasaraApi('GET', `/Customer/GetLastChargeTransaction/${encodeURIComponent(accId)}`).catch(() => null);
    const bData = beforeTx?.data || {};
    const lt = bData.latestTransaction || null;
    const beforeSys = Number(bData.OrderSequenceOnSystem ?? lt?.OrderSequence ?? 0);
    const beforeMeter = Number(bData.OrderSequenceOnMeter ?? bData.Account?.Meter?.OrderSequence ?? beforeSys);

    let actionRes = null;
    let usedEndpoint = '';
    if (lt && (lt.Id || lt.OrderId) && lt.IsWrittenOnCard === false && !lt.IsDeleted) {
        const oid = lt.Id || lt.OrderId;
        usedEndpoint = `/Recharge/CancelOrder/${oid}`;
        actionRes = await maasaraApi('GET', usedEndpoint).catch(() => null);
    }
    if (!actionRes || !actionRes.ok) {
        usedEndpoint = `/Order/UpdateLastOrderToCancel/${encodeURIComponent(accId)}`;
        actionRes = await maasaraApi('GET', usedEndpoint).catch(() => null);
    }
    if (!actionRes || !actionRes.ok) {
        usedEndpoint = `/Order/EditRechargeInvaildWriteReverese/${encodeURIComponent(accId)}`;
        actionRes = await maasaraApi('GET', usedEndpoint).catch(() => null);
    }

    invalidateMaasaraAccountCache(accId);
    const afterTx = await maasaraApi('GET', `/Customer/GetLastChargeTransaction/${encodeURIComponent(accId)}`).catch(() => null);
    const aData = afterTx?.data || {};
    const afterSys = Number(aData.OrderSequenceOnSystem ?? aData.latestTransaction?.OrderSequence ?? Math.max(0, beforeSys - 1));
    const afterMeter = Number(aData.OrderSequenceOnMeter ?? aData.Account?.Meter?.OrderSequence ?? Math.max(0, beforeMeter - 1));

    const reduced = afterSys < beforeSys || afterMeter < beforeMeter || Boolean(actionRes && actionRes.ok);
    return {
        success: reduced,
        source: 'maasara',
        syncedRemotely: Boolean(actionRes && actionRes.ok),
        usedEndpoint,
        data: {
            beforeSys,
            beforeMeter,
            chargeSequence: afterSys,
            chargeSequenceOnMeter: afterMeter
        },
        message: (actionRes && actionRes.ok)
            ? `تم تقليل شحنة من تسلسل المعصرة على السيرفر (${beforeSys} → ${afterSys}) ✓`
            : (actionRes?.message || 'تعذر تقليل التسلسل على خادم المعصرة (قد تكون آخر شحنة ملغاة بالفعل)')
    };
}

module.exports = {
    getMaasaraConfig,
    saveMaasaraConfig,
    syncCredentialsFromUnifiedLogin,
    getMaasaraStatus,
    ensureSession,
    discoverMaasaraRoutes,
    fetchDailyReport,
    maasaraApi,
    isMaasaraId,
    isMaasaraCustomer,
    extractMaasaraAccountId,
    startMaasaraCustomersSync,
    getMaasaraSyncStatus,
    searchMaasaraCustomersLive,
    resolveMaasaraAccountId,
    getMaasaraCustomerFull,
    getMaasaraMeterMovements,
    getMaasaraDebts,
    getMaasaraDebtTypes,
    payMaasaraDebt,
    delayMaasaraDebt,
    readMaasaraCustomerCard,
    writeMaasaraCharge,
    replaceMaasaraCard,
    readMaasaraControlCard,
    renewMaasaraControlCard,
    getMaasaraCustomerProfileInfo,
    getMaasaraChargesByYear,
    findCachedMaasaraMatch,
    getMaasaraCustomersCached,
    getMaasaraCanceledOrderInfo,
    writeMaasaraLastRechargeOnCard,
    correctMaasaraCanceledOrder,
    cancelMaasaraLastRecharge,
    getMaasaraSequenceDropdowns,
    getMaasaraEngineeringBySection,
    toggleMaasaraAccountSuspend,
    getMaasaraOrderSequenceReport,
    decrementMaasaraOrderSequence,
    updateCachedMaasaraSequence
};
