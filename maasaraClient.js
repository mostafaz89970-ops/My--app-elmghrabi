/**
 * maasaraClient.js
 * عميل الاتصال الآلي المباشر بمنظومة المعصرة (http://200.1.1.240:5050)
 * يعمل تلقائياً بالكامل في الخلفية لجلب مبيعات وشحنات المحصلين حسب التاريخ
 * يماثل تماماً آلية عمل المنظومة الموحدة (MEEDCO)
 */

const fs = require('fs');
const path = require('path');
const http = require('http');

const CONFIG_FILE = path.join(__dirname, 'maasara_config.json');
const MEEDCO_CONFIG_FILE = path.join(__dirname, 'meedco_config.json');
const CACHE_DIR = path.join(__dirname, 'reports_cache');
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
    if (useUnified && mCfg && mCfg.username) {
        const cleanSector = String(mCfg.sectorName || '').replace(/^\d+\s*-->\s*/, '').trim() || saved.sectorName || 'المنيا شمال';
        const deptCode = extractDeptCode(mCfg.subAdminName) || String(saved.departmentId || '526');
        const cleanDept = String(mCfg.subAdminName || '').replace(/^\d+\s*-->\s*/, '').trim() || saved.departmentName || 'بنى مزار شرق';
        return {
            unified: true,
            sectorId: mapSectorNameToMaasaraId(cleanSector),
            sectorName: cleanSector,
            departmentId: deptCode,
            departmentName: cleanDept,
            userId: mCfg.username,
            password: mCfg.password || saved.password || '',
            lastLogin: saved.lastLogin || null
        };
    }

    return {
        unified: false,
        sectorId: String(saved.sectorId || '8'),
        sectorName: saved.sectorName || 'المنيا شمال',
        departmentId: String(saved.departmentId || '526'),
        departmentName: saved.departmentName || 'بنى مزار شرق',
        userId: saved.userId || '',
        password: saved.password || '',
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
    const nextCfg = {
        unified: true,
        sectorId: sectorName ? mapSectorNameToMaasaraId(sectorName) : (credentials.sectorId || current.sectorId || '8'),
        sectorName: sectorName || current.sectorName || 'المنيا شمال',
        departmentId: deptCode,
        departmentName: deptName || current.departmentName || 'بنى مزار شرق',
        userId: String(credentials.username || current.userId || '').trim(),
        password: credentials.password !== undefined ? String(credentials.password) : (current.password || ''),
        lastLogin: current.lastLogin || null
    };
    saveMaasaraConfig(nextCfg);
    _session.cookieJar = {};
    _session.validUntil = 0;
    _session.lastError = null;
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
            timeout: 20000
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
async function ensureSession(forceFresh = false) {
    if (!forceFresh && _session.validUntil > Date.now() && _session.cookieJar['.AspNet.ApplicationCookie']) {
        return getCookieString();
    }

    const cfg = getMaasaraConfig();
    if (!cfg.userId || !cfg.password) {
        _session.lastError = 'يرجى إدخال اسم المستخدم وكلمة المرور في بوابة الدخول الموحد.';
        throw new Error(_session.lastError);
    }

    const loginPage = await httpReq({ path: '/Account/Login', method: 'GET', accept: 'text/html' });
    updateCookieJar(loginPage.headers['set-cookie']);

    const token = extractToken(loginPage.body);
    if (!token) {
        _session.lastError = 'تعذر استخراج رمز الحماية من صفحة تسجيل الدخول للمعصرة';
        throw new Error(_session.lastError);
    }

    const formParams = new URLSearchParams({
        __RequestVerificationToken: token,
        SectorId: String(cfg.sectorId || '8'),
        DepartmentId: String(cfg.departmentId || '526'),
        UserName: String(cfg.userId),
        Password: String(cfg.password),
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

    if (!_session.cookieJar['.AspNet.ApplicationCookie']) {
        const htmlErr = (loginResp.body || '').match(/field-validation-error[^>]*>([^<]+)<\/span>/)?.[1]
            || (loginResp.body || '').match(/validation-summary-errors[\s\S]*?<li[^>]*>([^<]+)<\/li>/)?.[1];
        const cleanErr = htmlErr ? htmlErr.trim() : 'فشل تسجيل الدخول لمنظومة المعصرة — تأكد من مطابقة كلمة المرور في المعصرة';
        _session.lastError = cleanErr;
        _session.validUntil = 0;
        throw new Error(cleanErr);
    }

    // الجلسة صالحة لمدة 60 دقيقة
    _session.validUntil = Date.now() + 60 * 60 * 1000;
    _session.lastError = null;
    _session.userId = cfg.userId;
    cfg.lastLogin = new Date().toISOString();
    saveMaasaraConfig(cfg);
    console.log('[Maasara] Login successful (unified user:', cfg.userId + ').');
    return getCookieString();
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
async function fetchDailyReport(dateStr, toDateStr = null) {
    if (!dateStr || dateStr.toLowerCase() === 'all') {
        dateStr = new Date().toISOString().slice(0, 10);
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
                    if (!userItemsMap[uName]) userItemsMap[uName] = [];
                    const txAmt = Math.round((Number(it.TotalAmount) || Number(it.NetAmount) || 0) * 100) / 100;
                    userItemsMap[uName].push({
                        meterNumber: String(it.SerialNumber || '').trim(),
                        customerName: String(it.CustomerCodyName || it.Name || it.CustomerCode || '').trim(),
                        subAdmin: String(it.Department || it.PointOfSaleName || '').trim(),
                        receiptNumber: String(it.OrderSequence || it.orderID || it.FawryFCRN || '').trim(),
                        paymentTime: String(it.TransactionDate || '').replace('T', ' ').trim(),
                        paymentDate: (it.TransactionDate ? it.TransactionDate.slice(0, 10) : fromDate),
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
                    const totalAmt = Math.round((Number(it.TotalAmount) || 0) * 100) / 100;
                    const netAmt = Math.round((Number(it.NetAmount) || 0) * 100) / 100;
                    const count = Number(it.RechargesCount) || 0;
                    if (totalAmt > 0 || count > 0) {
                        usersMap[uName] = {
                            userName: uName,
                            totalAmount: totalAmt,
                            netAmount: netAmt,
                            rechargesCount: count,
                            branch: it.PointOfSaleName || 'بنى مزار شرق',
                            items: userItemsMap[uName] || []
                        };
                    }
                });
            }
        } catch (_) {}

        // دمج المحصلين الذين وردت لهم شحنات تفصيلية ولم يظهروا في التجميعي
        for (const [uName, itms] of Object.entries(userItemsMap)) {
            if (!usersMap[uName] && itms.length > 0) {
                const uTotal = Math.round(itms.reduce((acc, x) => acc + x.amount, 0) * 100) / 100;
                usersMap[uName] = {
                    userName: uName,
                    totalAmount: uTotal,
                    netAmount: uTotal,
                    rechargesCount: itms.length,
                    branch: itms[0]?.subAdmin || 'بنى مزار شرق',
                    items: itms
                };
            } else if (usersMap[uName] && (!usersMap[uName].items || usersMap[uName].items.length === 0)) {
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

module.exports = {
    getMaasaraConfig,
    saveMaasaraConfig,
    syncCredentialsFromUnifiedLogin,
    getMaasaraStatus,
    ensureSession,
    discoverMaasaraRoutes,
    fetchDailyReport
};
