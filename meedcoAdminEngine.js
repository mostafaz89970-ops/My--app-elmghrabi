/**
 * MEEDCO Admin & Operations Bridge Engine
 * Connects all Admin, Organization, Technical, Financial, Card, Bulk-Import,
 * Help, and SuperAdmin modules directly to https://api-prod.meedco.cyuni.net
 * while providing automatic reference-endpoint hydration and local persistence
 * with pending-sync tracking whenever the active MEEDCO account returns 401.
 */

const fs = require('fs');
const path = require('path');
const uc = require('./unifiedCardClient');

const STORE_PATH = path.join(__dirname, 'admin_modules_store.json');
const DEBTS_STORE_PATH = path.join(__dirname, 'debts_store.json');

const PAGED_BODY = { pageSize: 500, pageNumber: 1, searchCriteria: '', filter: { searchCriteria: '' } };

function readStore() {
    try {
        if (fs.existsSync(STORE_PATH)) {
            const parsed = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
            if (parsed && typeof parsed === 'object') {
                return { modules: {}, meta: {}, ...parsed };
            }
        }
    } catch (_) {}
    return { modules: {}, meta: {} };
}

function writeStore(store) {
    try {
        fs.writeFileSync(STORE_PATH, JSON.stringify(store, null, 2), 'utf8');
        return true;
    } catch (_) {
        return false;
    }
}

function readDebtsStoreSafe() {
    try {
        if (fs.existsSync(DEBTS_STORE_PATH)) {
            return JSON.parse(fs.readFileSync(DEBTS_STORE_PATH, 'utf8')) || {};
        }
    } catch (_) {}
    return {};
}

function isOkStatus(res) {
    const st = Number(res?.status || 0);
    return st === 200 || st === 201 || st === 202;
}

function isAuthBlocked(res) {
    const st = Number(res?.status || 0);
    return st === 401 || st === 403;
}

function extractList(res) {
    if (!res) return [];
    if (Array.isArray(res.data)) return res.data;
    if (res.result && Array.isArray(res.result.data)) return res.result.data;
    if (res.data && res.data.result && Array.isArray(res.data.result.data)) return res.data.result.data;
    if (res.data && Array.isArray(res.data.result)) return res.data.result;
    if (res.data && Array.isArray(res.data.items)) return res.data.items;
    if (res.data && Array.isArray(res.data.data)) return res.data.data;
    if (Array.isArray(res.result)) return res.result;
    return [];
}

/**
 * Full Registry of MEEDCO Admin & Operational Modules
 */
const MODULES = {
    // 1. Organization Settings
    sectors: {
        title: 'القطاعات',
        category: 'organization',
        list: { method: 'GET', path: '/Sector/GetAll' },
        add: { method: 'POST', path: '/Sector/Add' },
        update: { method: 'PUT', path: '/Sector/Update' },
        del: { method: 'DELETE', path: '/Sector/Delete/{id}' },
        columns: [
            { key: 'id', label: 'الكود / المعرف' },
            { key: 'name', label: 'اسم القطاع' },
            { key: 'code', label: 'الكود المختصر' },
            { key: 'isActive', label: 'الحالة', type: 'bool' }
        ],
        fields: [
            { key: 'name', label: 'اسم القطاع', type: 'text', required: true },
            { key: 'code', label: 'كود القطاع', type: 'text' },
            { key: 'isActive', label: 'مفعل', type: 'checkbox', default: true }
        ]
    },
    'public-admins': {
        title: 'الإدارات العامة',
        category: 'organization',
        list: { method: 'GET', path: '/PublicAdministration/GetAll' },
        add: { method: 'POST', path: '/PublicAdministration/Add' },
        update: { method: 'PUT', path: '/PublicAdministration/Update' },
        del: { method: 'DELETE', path: '/PublicAdministration/Delete/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'name', label: 'اسم الإدارة العامة' },
            { key: 'code', label: 'الكود' },
            { key: 'sectorName', label: 'القطاع' },
            { key: 'cleaningFee', label: 'رسوم النظافة' },
            { key: 'isActive', label: 'الحالة', type: 'bool' }
        ],
        fields: [
            { key: 'sectorId', label: 'القطاع', type: 'select', lookup: 'sectors', required: true },
            { key: 'name', label: 'اسم الإدارة العامة', type: 'text', required: true },
            { key: 'code', label: 'الكود الرقمي', type: 'number', required: true },
            { key: 'provinceId', label: 'المحافظة (ProvinceId)', type: 'number', default: 1 },
            { key: 'cleaningFee', label: 'الحد الأدنى لرسوم النظافة', type: 'number', default: 0 },
            { key: 'cleaningFeeMax', label: 'الحد الأقصى لرسوم النظافة', type: 'number', default: 0 },
            { key: 'engineerCode', label: 'كود الهندسة', type: 'text' },
            { key: 'engineer', label: 'اسم المهندس المسؤول', type: 'text' },
            { key: 'isActive', label: 'مفعلة', type: 'checkbox', default: true }
        ]
    },
    'sub-admins': {
        title: 'الإدارات الفرعية / الهندسات',
        category: 'organization',
        list: { method: 'GET', path: '/SubAdministration/GetAll' },
        add: { method: 'POST', path: '/SubAdministration/Add' },
        update: { method: 'PUT', path: '/SubAdministration/Update' },
        del: { method: 'DELETE', path: '/SubAdministration/Delete/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'name', label: 'اسم الإدارة الفرعية' },
            { key: 'code', label: 'الكود' },
            { key: 'publicAdministrationName', label: 'الإدارة العامة' },
            { key: 'isActive', label: 'الحالة', type: 'bool' }
        ],
        fields: [
            { key: 'sectorId', label: 'القطاع', type: 'select', lookup: 'sectors', required: true },
            { key: 'publicAdministrationId', label: 'الإدارة العامة', type: 'select', lookup: 'publicAdmins', required: true },
            { key: 'name', label: 'اسم الإدارة الفرعية', type: 'text', required: true },
            { key: 'code', label: 'الكود (1-3 أرقام)', type: 'number', required: true },
            { key: 'cleaningFee', label: 'رسوم النظافة', type: 'number', default: 0 },
            { key: 'cleaningFeeMax', label: 'أقصى رسوم نظافة', type: 'number', default: 0 },
            { key: 'isActive', label: 'مفعلة', type: 'checkbox', default: true }
        ]
    },
    regions: {
        title: 'المناطق والشياخات',
        category: 'organization',
        list: { method: 'POST', path: '/Region/GetPaged', body: PAGED_BODY },
        add: { method: 'POST', path: '/Region/Add' },
        update: { method: 'PUT', path: '/Region/Update' },
        del: { method: 'DELETE', path: '/Region/Delete/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'name', label: 'اسم المنطقة' },
            { key: 'code', label: 'كود المنطقة' },
            { key: 'subAdministrationName', label: 'الإدارة الفرعية' },
            { key: 'isActive', label: 'الحالة', type: 'bool' }
        ],
        fields: [
            { key: 'subAdministrationId', label: 'الإدارة الفرعية', type: 'select', lookup: 'subAdmins' },
            { key: 'name', label: 'اسم المنطقة', type: 'text', required: true },
            { key: 'code', label: 'كود المنطقة', type: 'number', required: true },
            { key: 'cleaningFee', label: 'رسوم النظافة', type: 'number', default: 0 },
            { key: 'cleaningFeeMax', label: 'أقصى رسوم نظافة', type: 'number', default: 0 },
            { key: 'isActive', label: 'مفعلة', type: 'checkbox', default: true }
        ]
    },
    dailies: {
        title: 'اليوميات',
        category: 'organization',
        list: { method: 'POST', path: '/Daily/GetPaged', body: PAGED_BODY },
        add: { method: 'POST', path: '/Daily/Add' },
        update: { method: 'PUT', path: '/Daily/Update' },
        del: { method: 'DELETE', path: '/Daily/Delete/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'name', label: 'اسم اليومية' },
            { key: 'code', label: 'كود اليومية' },
            { key: 'regionName', label: 'المنطقة' },
            { key: 'isActive', label: 'الحالة', type: 'bool' }
        ],
        fields: [
            { key: 'sectorId', label: 'القطاع', type: 'select', lookup: 'sectors' },
            { key: 'publicAdministrationId', label: 'الإدارة العامة', type: 'select', lookup: 'publicAdmins' },
            { key: 'subAdministrationId', label: 'الإدارة الفرعية', type: 'select', lookup: 'subAdmins' },
            { key: 'regionId', label: 'المنطقة', type: 'select', lookup: 'regions' },
            { key: 'name', label: 'اسم اليومية', type: 'text', required: true },
            { key: 'code', label: 'كود اليومية', type: 'number', required: true },
            { key: 'isActive', label: 'مفعلة', type: 'checkbox', default: true }
        ]
    },
    'commercial-sectors': {
        title: 'القطاعات التجارية الكبار',
        category: 'organization',
        list: { method: 'GET', path: '/CommercialSector/GetAll' },
        add: { method: 'POST', path: '/CommercialSector/Add' },
        update: { method: 'PUT', path: '/CommercialSector/Update' },
        del: { method: 'DELETE', path: '/CommercialSector/Delete/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'name', label: 'اسم القطاع التجاري' },
            { key: 'code', label: 'الكود' },
            { key: 'paymentTypeName', label: 'نظام الدفع' },
            { key: 'isActive', label: 'الحالة', type: 'bool' }
        ],
        fields: [
            { key: 'name', label: 'اسم القطاع التجاري', type: 'text', required: true },
            { key: 'code', label: 'الكود', type: 'number', required: true },
            { key: 'paymentTypeId', label: 'نوع الدفع (1=نقدي/آجل)', type: 'number', default: 1 },
            { key: 'isActive', label: 'مفعل', type: 'checkbox', default: true }
        ]
    },
    'purposes-use': {
        title: 'أغراض الاستخدام',
        category: 'organization',
        list: { method: 'GET', path: '/PurposesOfUse/GetAll' },
        add: { method: 'POST', path: '/PurposesOfUse/Add' },
        update: { method: 'PUT', path: '/PurposesOfUse/Update' },
        del: { method: 'DELETE', path: '/PurposesOfUse/Delete/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'name', label: 'غرض الاستخدام' },
            { key: 'code', label: 'الكود' },
            { key: 'commercialSectorName', label: 'القطاع التجاري' },
            { key: 'isActive', label: 'الحالة', type: 'bool' }
        ],
        fields: [
            { key: 'name', label: 'اسم غرض الاستخدام', type: 'text', required: true },
            { key: 'code', label: 'الكود', type: 'number', required: true },
            { key: 'commercialSectorId', label: 'القطاع التجاري', type: 'select', lookup: 'commercialSectors' },
            { key: 'isActive', label: 'مفعل', type: 'checkbox', default: true }
        ]
    },
    holidays: {
        title: 'العطلات الرسمية والراحة الأسبوعية',
        category: 'organization',
        list: { method: 'GET', path: '/Holidays/GetAll' },
        add: { method: 'POST', path: '/Holidays/Add' },
        update: { method: 'PUT', path: '/Holidays/Update' },
        del: { method: 'DELETE', path: '/Holidays/Delete/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'holidayName', label: 'اسم الإجازة / العطلة' },
            { key: 'holidayDate', label: 'التاريخ', type: 'date' },
            { key: 'typeLabel', label: 'النوع' }
        ],
        fields: [
            { key: 'holidayName', label: 'اسم العطلة / الإجازة', type: 'text', required: true },
            { key: 'holidayDate', label: 'تاريخ الإجازة', type: 'date', required: true },
            { key: 'isWeekend', label: 'راحة أسبوعية / وقت صديق', type: 'checkbox', default: false }
        ]
    },
    alerts: {
        title: 'التنبيهات والإشعارات والرسائل',
        category: 'organization',
        list: { method: 'GET', path: '/Alert/GetAll' },
        add: { method: 'POST', path: '/Alert/Add' },
        update: { method: 'PUT', path: '/Alert/Update' },
        del: { method: 'DELETE', path: '/Alert/Delete/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'title', label: 'عنوان التنبيه / الرسالة' },
            { key: 'body', label: 'المحتوى' },
            { key: 'dateTo', label: 'ساري حتى', type: 'date' },
            { key: 'isActive', label: 'الحالة', type: 'bool' }
        ],
        fields: [
            { key: 'title', label: 'عنوان التنبيه', type: 'text', required: true },
            { key: 'body', label: 'نص التنبيه / الرسالة', type: 'textarea', required: true },
            { key: 'dateFrom', label: 'من تاريخ', type: 'date' },
            { key: 'dateTo', label: 'إلى تاريخ', type: 'date' },
            { key: 'isActive', label: 'نشط', type: 'checkbox', default: true }
        ]
    },
    jobs: {
        title: 'الوظائف العامة',
        category: 'organization',
        list: { method: 'GET', path: '/Job/GetAll' },
        add: { method: 'POST', path: '/Job/Add' },
        update: { method: 'PUT', path: '/Job/Update' },
        del: { method: 'DELETE', path: '/Job/Delete/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'name', label: 'اسم الوظيفة' },
            { key: 'isActive', label: 'الحالة', type: 'bool' }
        ],
        fields: [
            { key: 'name', label: 'اسم الوظيفة', type: 'text', required: true },
            { key: 'isActive', label: 'مفعلة', type: 'checkbox', default: true }
        ]
    },

    // 2. Meters, Activities & Technical Settings
    activities: {
        title: 'الأنشطة (التعريفات والشرائح)',
        category: 'technical',
        list: { method: 'GET', path: '/activities/GetAll' },
        add: { method: 'POST', path: '/activities/Add' },
        update: { method: 'PUT', path: '/activities/Update' },
        del: { method: 'DELETE', path: '/activities/Delete/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'name', label: 'اسم النشاط' },
            { key: 'customerTypeName', label: 'نوع المشترك' },
            { key: 'minCharge', label: 'الحد الأدنى للشحن' },
            { key: 'isActive', label: 'الحالة', type: 'bool' }
        ],
        fields: [
            { key: 'name', label: 'اسم النشاط / التعريفة', type: 'text', required: true },
            { key: 'customerTypeId', label: 'نوع المشترك (46=صغار / 47=كبار)', type: 'number', default: 46 },
            { key: 'minCharge', label: 'الحد الأدنى للشحن (ج.م)', type: 'number', default: 0 },
            { key: 'notes', label: 'ملاحظات', type: 'text' },
            { key: 'isActive', label: 'مفعل', type: 'checkbox', default: true }
        ]
    },
    'cody-tariff': {
        title: 'تعريفات المشترك الكودي',
        category: 'technical',
        list: { method: 'POST', path: '/Activities/GetCodyTariffs', body: PAGED_BODY },
        add: { method: 'POST', path: '/Activities/AddCodyTariff' },
        update: { method: 'PUT', path: '/Activities/UpdateCodyTariff/{id}' },
        del: { method: 'DELETE', path: '/Activities/DeleteCodyTariff/{id}' },
        toggle: { method: 'PUT', path: '/Activities/ToggleActivationForCodyTariff/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'name', label: 'اسم التعريفة' },
            { key: 'activityName', label: 'النشاط' },
            { key: 'price', label: 'السعر' },
            { key: 'isActive', label: 'مفعل', type: 'bool' }
        ],
        fields: [
            { key: 'name', label: 'اسم تعريفة الكودي', type: 'text', required: true },
            { key: 'activityId', label: 'النشاط', type: 'select', lookup: 'activities' },
            { key: 'price', label: 'سعر الكيلووات / الرسم', type: 'number', default: 0 },
            { key: 'isActive', label: 'مفعل', type: 'checkbox', default: true }
        ]
    },
    'temp-cody-tariff': {
        title: 'تعريفات المشترك الكودي المؤقت',
        category: 'technical',
        list: { method: 'POST', path: '/Activities/GetTempCodyTariffs', body: PAGED_BODY },
        add: { method: 'POST', path: '/Activities/AddTempCodyTariff' },
        update: { method: 'PUT', path: '/Activities/UpdateTempCodyTariff/{id}' },
        del: { method: 'DELETE', path: '/Activities/DeleteTempCodyTariff/{id}' },
        toggle: { method: 'PUT', path: '/Activities/ToggleActivationForTempCodyTariff/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'name', label: 'اسم التعريفة المؤقتة' },
            { key: 'price', label: 'القيمة' },
            { key: 'effectiveDate', label: 'تاريخ السريان', type: 'date' },
            { key: 'isActive', label: 'مفعل', type: 'bool' }
        ],
        fields: [
            { key: 'name', label: 'اسم التعريفة المؤقتة', type: 'text', required: true },
            { key: 'price', label: 'السعر الموحد (ج.م)', type: 'number', required: true },
            { key: 'effectiveDate', label: 'تاريخ السريان', type: 'date' },
            { key: 'isActive', label: 'مفعل', type: 'checkbox', default: true }
        ]
    },
    'place-descriptions': {
        title: 'وصف المكان',
        category: 'technical',
        list: { method: 'GET', path: '/PlaceDescription/GetAll' },
        add: { method: 'POST', path: '/PlaceDescription/Add' },
        update: { method: 'PUT', path: '/PlaceDescription/Update' },
        del: { method: 'DELETE', path: '/PlaceDescription/Delete/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'name', label: 'وصف المكان' },
            { key: 'activityName', label: 'النشاط' },
            { key: 'cleaningFee', label: 'رسوم النظافة' },
            { key: 'isActive', label: 'الحالة', type: 'bool' }
        ],
        fields: [
            { key: 'name', label: 'وصف المكان', type: 'text', required: true },
            { key: 'placeDescriptionTypeId', label: 'اسم وصف المكان', type: 'select', lookup: 'placeDescriptionTypes' },
            { key: 'activityId', label: 'النشاط', type: 'select', lookup: 'activities' },
            { key: 'cleaningFee', label: 'رسوم النظافة (ج.م)', type: 'number', default: 0 },
            { key: 'isActive', label: 'مفعل', type: 'checkbox', default: true }
        ]
    },
    'place-description-types': {
        title: 'اسم وصف المكان',
        category: 'technical',
        list: { method: 'GET', path: '/PlaceDescriptionType/GetAll' },
        add: { method: 'POST', path: '/PlaceDescriptionType/Add' },
        update: { method: 'PUT', path: '/PlaceDescriptionType/Update' },
        del: { method: 'DELETE', path: '/PlaceDescriptionType/Delete/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'name', label: 'اسم وصف المكان' },
            { key: 'customerTypeId', label: 'نوع المشترك' },
            { key: 'isActive', label: 'الحالة', type: 'bool' }
        ],
        fields: [
            { key: 'name', label: 'اسم وصف المكان', type: 'text', required: true },
            { key: 'customerTypeId', label: 'نوع المشترك (46=صغار / 47=كبار)', type: 'number', default: 46 },
            { key: 'isActive', label: 'مفعل', type: 'checkbox', default: true }
        ]
    },
    'meter-companies': {
        title: 'شركات توريد العدادات',
        category: 'meters',
        list: { method: 'GET', path: '/MeterCompany/GetAll' },
        add: { method: 'POST', path: '/MeterCompany/Add' },
        update: { method: 'PUT', path: '/MeterCompany/Update' },
        del: { method: 'DELETE', path: '/MeterCompany/Delete/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'name', label: 'اسم الشركة' },
            { key: 'code', label: 'الكود' },
            { key: 'companyCode', label: 'كود التوريد' },
            { key: 'controlCardLevel', label: 'مستوى كارت التحكم' },
            { key: 'isActive', label: 'الحالة', type: 'bool' }
        ],
        fields: [
            { key: 'name', label: 'اسم الشركة الموردة', type: 'text', required: true },
            { key: 'code', label: 'الكود الرقمي', type: 'number', required: true },
            { key: 'companyCode', label: 'كود الشركة', type: 'number' },
            { key: 'indirectCompanyCode', label: 'كود غير مباشر', type: 'number' },
            { key: 'controlCardLevel', label: 'مستوى كارت التحكم', type: 'number', default: 1 },
            { key: 'isActive', label: 'مفعلة', type: 'checkbox', default: true }
        ]
    },
    'meter-types': {
        title: 'أنواع العدادات (أحادي / ثلاثي)',
        category: 'meters',
        list: { method: 'GET', path: '/MeterType/GetAll' },
        add: { method: 'POST', path: '/MeterType/Add' },
        update: { method: 'PUT', path: '/MeterType/Update' },
        del: { method: 'DELETE', path: '/MeterType/Delete/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'name', label: 'نوع العداد' },
            { key: 'meterCompanyName', label: 'الشركة المصنعة' },
            { key: 'singleTripleName', label: 'الطور' }
        ],
        fields: [
            { key: 'name', label: 'اسم نوع العداد', type: 'text', required: true },
            { key: 'meterCompanyId', label: 'شركة العداد', type: 'select', lookup: 'meterCompanies', required: true },
            { key: 'singleTripleId', label: 'الطور (1=أحادي / 2=ثلاثي)', type: 'number', default: 1, required: true }
        ]
    },
    'meter-prices': {
        title: 'أسعار العدادات والشحنات المبدئية',
        category: 'meters',
        list: { method: 'POST', path: '/MeterPrice/GetPaged', body: PAGED_BODY },
        add: { method: 'POST', path: '/MeterPrice/Add' },
        update: { method: 'PUT', path: '/MeterPrice/Update' },
        del: { method: 'DELETE', path: '/MeterPrice/Delete/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'activityName', label: 'النشاط' },
            { key: 'subscribtionTypeName', label: 'نوع الاشتراك' },
            { key: 'meterCompanyName', label: 'الشركة' },
            { key: 'meterTypeName', label: 'النوع' },
            { key: 'price', label: 'سعر العداد' },
            { key: 'initialChargeValue', label: 'الشحنة المبدئية' },
            { key: 'numberOfInstallments', label: 'الأقساط' },
            { key: 'sourceLabel', label: 'المصدر' }
        ],
        fields: [
            { key: 'activityId', label: 'النشاط', type: 'select', lookup: 'activities', required: true },
            { key: 'subscribtionTypeId', label: 'نوع الاشتراك', type: 'select', lookup: 'subscriptionTypes', default: 49, required: true },
            { key: 'meterCompanyId', label: 'الشركة الموردة', type: 'select', lookup: 'meterCompanies', required: true },
            { key: 'meterTypeId', label: 'نوع العداد', type: 'select', lookup: 'meterTypes', required: true },
            { key: 'price', label: 'سعر العداد (ج.م)', type: 'number', default: 0, required: true },
            { key: 'initialChargeValue', label: 'قيمة الشحنة المبدئية (ج.م)', type: 'number', required: true },
            { key: 'numberOfInstallments', label: 'عدد الأقساط', type: 'number', default: 1, required: true },
            { key: 'isAddCardPrice', label: 'إضافة ثمن الكارت', type: 'checkbox', default: true },
            { key: 'isAddInitialCharge', label: 'إضافة الشحنة المبدئية', type: 'checkbox', default: true }
        ]
    },
    'recharge-centers': {
        title: 'مراكز الشحن',
        category: 'technical',
        list: { method: 'POST', path: '/RechargeCenter/GetPaged', body: PAGED_BODY },
        add: { method: 'POST', path: '/RechargeCenter/Add' },
        update: { method: 'PUT', path: '/RechargeCenter/Update' },
        del: { method: 'DELETE', path: '/RechargeCenter/Delete/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'name', label: 'اسم مركز الشحن' },
            { key: 'code', label: 'الكود' },
            { key: 'publicAdministrationName', label: 'الإدارة العامة' },
            { key: 'isActive', label: 'الحالة', type: 'bool' }
        ],
        fields: [
            { key: 'name', label: 'اسم مركز الشحن', type: 'text', required: true },
            { key: 'code', label: 'الكود', type: 'text', required: true },
            { key: 'publicAdministrationId', label: 'الإدارة العامة', type: 'select', lookup: 'publicAdmins' },
            { key: 'isActive', label: 'مفعل', type: 'checkbox', default: true }
        ]
    },
    'charge-units': {
        title: 'وحدات الشحن ومستخدموها',
        category: 'technical',
        list: { method: 'GET', path: '/ChargeUnit/GetAll' },
        add: { method: 'POST', path: '/ChargeUnit/Add' },
        update: { method: 'PUT', path: '/ChargeUnit/Update' },
        del: { method: 'DELETE', path: '/ChargeUnit/Delete/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'code', label: 'كود الوحدة' },
            { key: 'description', label: 'الوصف' },
            { key: 'ipAddress', label: 'عنوان IP' },
            { key: 'rechargeCenterName', label: 'مركز الشحن' },
            { key: 'isActive', label: 'الحالة', type: 'bool' }
        ],
        fields: [
            { key: 'code', label: 'كود وحدة الشحن', type: 'text', required: true },
            { key: 'description', label: 'الوصف', type: 'text' },
            { key: 'ipAddress', label: 'عنوان IP', type: 'text' },
            { key: 'isActive', label: 'مفعلة', type: 'checkbox', default: true }
        ]
    },
    'customize-abuses': {
        title: 'تخصيص التلاعبات والشرائح',
        category: 'technical',
        list: { method: 'GET', path: '/CustomizeAbuses/GetAll' },
        add: { method: 'POST', path: '/CustomizeAbuses/Add' },
        update: { method: 'PUT', path: '/CustomizeAbuses/Update' },
        del: { method: 'DELETE', path: '/CustomizeAbuses/Delete/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'abuseTypeName', label: 'نوع التلاعب' },
            { key: 'activityName', label: 'النشاط' },
            { key: 'value', label: 'القيمة / الغرامة' },
            { key: 'isStopCharge', label: 'إيقاف شحن', type: 'bool' },
            { key: 'isAddedAutomatic', label: 'إضافة تلقائية', type: 'bool' }
        ],
        fields: [
            { key: 'abuseTypeId', label: 'نوع التلاعب', type: 'select', lookup: 'abuseTypes', required: true },
            { key: 'activityId', label: 'النشاط', type: 'select', lookup: 'activities', required: true },
            { key: 'value', label: 'قيمة التلاعب / الغرامة', type: 'number', required: true },
            { key: 'isStopCharge', label: 'يوقف الشحن', type: 'checkbox', default: false },
            { key: 'isWarningMessage', label: 'إظهار رسالة تحذير', type: 'checkbox', default: true },
            { key: 'isAddedAutomatic', label: 'إضافة تلقائية', type: 'checkbox', default: false }
        ]
    },
    'meter-check-status': {
        title: 'حالات المرور على العداد',
        category: 'meters',
        list: { method: 'POST', path: '/MeterCheckStatus/GetPaged', body: PAGED_BODY },
        add: { method: 'POST', path: '/MeterCheckStatus/Add' },
        update: { method: 'PUT', path: '/MeterCheckStatus/Update' },
        del: { method: 'DELETE', path: '/MeterCheckStatus/Delete/{id}' },
        toggle: { method: 'PUT', path: '/MeterCheckStatus/ToggleActivation/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'name', label: 'حالة المرور / الفحص' },
            { key: 'isActive', label: 'مفعلة', type: 'bool' },
            { key: 'sourceLabel', label: 'المصدر' }
        ],
        fields: [
            { key: 'name', label: 'اسم حالة المرور على العداد', type: 'text', required: true },
            { key: 'isActive', label: 'مفعلة', type: 'checkbox', default: true }
        ]
    },
    'meter-logs': {
        title: 'سجلات وحركات العدادات (Meter Logs)',
        category: 'meters',
        readOnly: true,
        list: { method: 'GET', path: '/Meter/GetMeterLogs' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'meterNumber', label: 'رقم العداد' },
            { key: 'customerName', label: 'اسم المشترك / البيان' },
            { key: 'actionName', label: 'الإجراء / الحركة' },
            { key: 'amount', label: 'المبلغ / الرصيد' },
            { key: 'receiptNumber', label: 'رقم الإيصال / الحركة' },
            { key: 'userName', label: 'المستخدم' },
            { key: 'sourceLabel', label: 'المصدر' },
            { key: 'createdDate', label: 'التاريخ', type: 'date' }
        ],
        fields: []
    },
    'contracting-companies': {
        title: 'شركات المقاولات',
        category: 'technical',
        list: { method: 'GET', path: '/ContractingCompany/GetAll' },
        add: { method: 'POST', path: '/ContractingCompany/Add' },
        update: { method: 'PUT', path: '/ContractingCompany/Update' },
        del: { method: 'DELETE', path: '/ContractingCompany/Delete/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'name', label: 'اسم شركة المقاولات' },
            { key: 'phone', label: 'الهاتف' },
            { key: 'isActive', label: 'مفعلة', type: 'bool' }
        ],
        fields: [
            { key: 'name', label: 'اسم شركة المقاولات', type: 'text', required: true },
            { key: 'phone', label: 'رقم الهاتف', type: 'text' },
            { key: 'address', label: 'العنوان', type: 'text' },
            { key: 'isActive', label: 'مفعلة', type: 'checkbox', default: true }
        ]
    },
    reasons: {
        title: 'الأسباب',
        category: 'technical',
        list: { method: 'GET', path: '/Reason/GetAll' },
        add: { method: 'POST', path: '/Reason/Add' },
        update: { method: 'PUT', path: '/Reason/Update' },
        del: { method: 'DELETE', path: '/Reason/Delete/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'name', label: 'السبب' },
            { key: 'reasonTypeName', label: 'نوع السبب' },
            { key: 'isActive', label: 'الحالة', type: 'bool' }
        ],
        fields: [
            { key: 'name', label: 'وصف السبب', type: 'text', required: true },
            { key: 'reasonTypeId', label: 'نوع السبب (رقم)', type: 'number', default: 1, required: true },
            { key: 'isActive', label: 'مفعل', type: 'checkbox', default: true }
        ]
    },
    'reason-types': {
        title: 'أنواع الأسباب',
        category: 'technical',
        list: { method: 'GET', path: '/ReasonType/GetAll' },
        add: { method: 'POST', path: '/ReasonType/Add' },
        update: { method: 'PUT', path: '/ReasonType/Update' },
        del: { method: 'DELETE', path: '/ReasonType/Delete/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'name', label: 'نوع السبب' },
            { key: 'isActive', label: 'الحالة', type: 'bool' }
        ],
        fields: [
            { key: 'name', label: 'اسم نوع السبب', type: 'text', required: true },
            { key: 'isActive', label: 'مفعل', type: 'checkbox', default: true }
        ]
    },
    'meter-error-codes': {
        title: 'أكواد أخطاء العدادات',
        category: 'meters',
        list: { method: 'POST', path: '/MeterErrorCode/GetPaged', body: PAGED_BODY },
        add: { method: 'POST', path: '/MeterErrorCode/Add' },
        update: { method: 'PUT', path: '/MeterErrorCode/Update' },
        del: { method: 'DELETE', path: '/MeterErrorCode/Delete/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'code', label: 'كود الخطأ' },
            { key: 'description', label: 'المعنى والوصف' },
            { key: 'meterCompanyName', label: 'الشركة' },
            { key: 'meterPhaseTypeName', label: 'الطور' }
        ],
        fields: [
            { key: 'code', label: 'كود الخطأ', type: 'text', required: true },
            { key: 'description', label: 'وصف الخطأ والإجراء', type: 'textarea', required: true },
            { key: 'meterCompanyId', label: 'شركة العداد', type: 'select', lookup: 'meterCompanies', required: true },
            { key: 'meterPhaseTypeId', label: 'نوع الطور (1=أحادي / 2=ثلاثي)', type: 'number', default: 1, required: true }
        ]
    },

    // 3. Technicians & Examiners
    'technicians-list': {
        title: 'إدارة الفنيين والانتدابات',
        category: 'staff',
        list: { method: 'POST', path: '/Technicians/GetPaged', body: PAGED_BODY },
        add: { method: 'POST', path: '/Technicians/Add' },
        update: { method: 'PUT', path: '/Technicians/Update' },
        del: { method: 'DELETE', path: '/Technicians/Delete/{id}' },
        toggle: { method: 'PUT', path: '/Technicians/ToggleActivation/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'name', label: 'اسم الفني' },
            { key: 'nationalId', label: 'الرقم القومي' },
            { key: 'phoneNumber', label: 'الهاتف' },
            { key: 'roleTypeName', label: 'الوظيفة' },
            { key: 'isActive', label: 'الحالة', type: 'bool' }
        ],
        fields: [
            { key: 'name', label: 'اسم الفني', type: 'text', required: true },
            { key: 'nationalId', label: 'الرقم القومي', type: 'text' },
            { key: 'phoneNumber', label: 'رقم الهاتف', type: 'text' },
            { key: 'technicianRoleTypeId', label: 'وظيفة الفني', type: 'select', lookup: 'technicianRoles' },
            { key: 'subAdministrationId', label: 'الإدارة الفرعية', type: 'select', lookup: 'subAdmins' },
            { key: 'delegateToSubAdminId', label: 'انتداب إلى إدارة فرعية (اختياري)', type: 'select', lookup: 'subAdmins' },
            { key: 'isActive', label: 'مفعل', type: 'checkbox', default: true }
        ]
    },
    'technician-roles': {
        title: 'وظائف الفنيين',
        category: 'staff',
        list: { method: 'GET', path: '/TechniciansRolesTypes/GetAll' },
        add: { method: 'POST', path: '/TechniciansRolesTypes/Add' },
        update: { method: 'PUT', path: '/TechniciansRolesTypes/Update' },
        del: { method: 'DELETE', path: '/TechniciansRolesTypes/Delete/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'name', label: 'اسم وظيفة الفني' },
            { key: 'isActive', label: 'مفعلة', type: 'bool' }
        ],
        fields: [
            { key: 'name', label: 'اسم وظيفة الفني', type: 'text', required: true },
            { key: 'isActive', label: 'مفعلة', type: 'checkbox', default: true }
        ]
    },
    examiners: {
        title: 'إدارة الكشافين',
        category: 'staff',
        list: { method: 'POST', path: '/Examiners/GetPaged', body: PAGED_BODY },
        add: { method: 'POST', path: '/Examiners/Add' },
        update: { method: 'PUT', path: '/Examiners/Update' },
        del: { method: 'DELETE', path: '/Examiners/Delete/{id}' },
        toggle: { method: 'PUT', path: '/Examiners/ToggleActivation/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'name', label: 'اسم الكشاف' },
            { key: 'nationalId', label: 'الرقم القومي' },
            { key: 'phoneNumber', label: 'الهاتف' },
            { key: 'isActive', label: 'الحالة', type: 'bool' }
        ],
        fields: [
            { key: 'name', label: 'اسم الكشاف', type: 'text', required: true },
            { key: 'nationalId', label: 'الرقم القومي', type: 'text' },
            { key: 'phoneNumber', label: 'رقم الهاتف', type: 'text' },
            { key: 'subAdministrationId', label: 'الإدارة الفرعية', type: 'select', lookup: 'subAdmins' },
            { key: 'isActive', label: 'مفعل', type: 'checkbox', default: true }
        ]
    },

    // 4. Financials
    fees: {
        title: 'الرسوم والدمغات',
        category: 'financials',
        list: { method: 'GET', path: '/Fees/GetAll' },
        add: { method: 'POST', path: '/Fees/Add' },
        update: { method: 'PUT', path: '/Fees/Update' },
        del: { method: 'DELETE', path: '/Fees/Delete/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'name', label: 'اسم الرسم / الدمغة' },
            { key: 'type', label: 'التصنيف' },
            { key: 'value', label: 'القيمة' },
            { key: 'unit', label: 'الوحدة' },
            { key: 'active', label: 'مفعل', type: 'bool' }
        ],
        fields: [
            { key: 'name', label: 'اسم الرسم / الدمغة', type: 'text', required: true },
            { key: 'type', label: 'التصنيف', type: 'text', default: 'رسم إداري' },
            { key: 'value', label: 'القيمة', type: 'number', required: true },
            { key: 'unit', label: 'الوحدة (ج.م / %)', type: 'text', default: 'ج.م' },
            { key: 'active', label: 'مفعل', type: 'checkbox', default: true }
        ]
    },
    'cleaning-exceptions': {
        title: 'استثناءات رسوم النظافة',
        category: 'financials',
        list: { method: 'POST', path: '/CleaningFeeException/GetPaged', body: PAGED_BODY },
        add: { method: 'POST', path: '/CleaningFeeException/Add' },
        update: { method: 'PUT', path: '/CleaningFeeException/Update' },
        del: { method: 'DELETE', path: '/CleaningFeeException/Delete/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'customerName', label: 'اسم المشترك / البيان' },
            { key: 'customerCode', label: 'كود المشترك' },
            { key: 'reason', label: 'سبب الاستثناء' },
            { key: 'minFee', label: 'الحد الأدنى' },
            { key: 'maxFee', label: 'الحد الأقصى' },
            { key: 'startDate', label: 'من تاريخ', type: 'date' },
            { key: 'endDate', label: 'إلى تاريخ', type: 'date' }
        ],
        fields: [
            { key: 'customerCode', label: 'كود المشترك', type: 'text', required: true },
            { key: 'customerName', label: 'اسم المشترك', type: 'text', required: true },
            { key: 'reason', label: 'سبب الاستثناء', type: 'text', required: true },
            { key: 'minFee', label: 'الحد الأدنى للرسوم', type: 'number', default: 0 },
            { key: 'maxFee', label: 'الحد الأقصى للرسوم', type: 'number', default: 0 },
            { key: 'startDate', label: 'تاريخ البدء', type: 'date' },
            { key: 'endDate', label: 'تاريخ الانتهاء', type: 'date' }
        ]
    },
    'cleaning-classified': {
        title: 'رسوم النظافة حسب النشاط والتصنيف',
        category: 'financials',
        list: { method: 'POST', path: '/CleaningFeeForActivityAndClass/GetPaged', body: PAGED_BODY },
        add: { method: 'POST', path: '/CleaningFeeForActivityAndClass/Add' },
        update: { method: 'PUT', path: '/CleaningFeeForActivityAndClass/Update' },
        del: { method: 'DELETE', path: '/CleaningFeeForActivityAndClass/Delete/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'activityName', label: 'النشاط' },
            { key: 'placeDescriptionName', label: 'وصف المكان' },
            { key: 'feeValue', label: 'قيمة رسم النظافة' }
        ],
        fields: [
            { key: 'activityId', label: 'النشاط', type: 'select', lookup: 'activities', required: true },
            { key: 'placeDescriptionId', label: 'وصف المكان', type: 'select', lookup: 'placeDescriptions' },
            { key: 'feeValue', label: 'قيمة رسم النظافة (ج.م)', type: 'number', required: true }
        ]
    },
    'peak-debt-settings': {
        title: 'إعدادات دين بدل فرق ذروة',
        category: 'financials',
        list: { method: 'POST', path: '/api/peak-debt-settings/get-all', body: PAGED_BODY },
        add: { method: 'POST', path: '/api/peak-debt-settings/add' },
        update: { method: 'PUT', path: '/api/peak-debt-settings/update/{id}' },
        del: { method: 'DELETE', path: '/api/peak-debt-settings/delete/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'activityName', label: 'النشاط' },
            { key: 'placeDescriptionName', label: 'وصف المكان' },
            { key: 'consumptionKwThreshold', label: 'حد الكيلو وات (ك.و.س)' },
            { key: 'percentage', label: 'النسبة المئوية (%)' }
        ],
        fields: [
            { key: 'activityId', label: 'النشاط', type: 'select', lookup: 'activities', required: true },
            { key: 'placeDescriptionName', label: 'وصف المكان', type: 'text', required: true },
            { key: 'consumptionKwThreshold', label: 'كمية الكيلو وات الحدية', type: 'number', required: true },
            { key: 'percentage', label: 'النسبة المئوية (%)', type: 'number', required: true }
        ]
    },
    'broadcasting-fee': {
        title: 'رسم الإذاعة',
        category: 'financials',
        list: { method: 'GET', path: '/BroadCastingFee/GetAll' },
        add: { method: 'POST', path: '/BroadCastingFee/Add' },
        update: { method: 'PUT', path: '/BroadCastingFee/Update' },
        del: { method: 'DELETE', path: '/BroadCastingFee/Delete/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'activityName', label: 'النشاط' },
            { key: 'broadcastingFeeFromKW', label: 'من (ك.و.س)' },
            { key: 'value', label: 'قيمة الرسم' }
        ],
        fields: [
            { key: 'customerTypeId', label: 'نوع المشترك (46=صغار / 47=كبار)', type: 'number', default: 46, required: true },
            { key: 'provinceId', label: 'المحافظة (ProvinceId)', type: 'number', default: 1, required: true },
            { key: 'activityId', label: 'النشاط', type: 'select', lookup: 'activities', required: true },
            { key: 'broadcastingFeeFromKW', label: 'بدء احتساب الرسم من (ك.و.س)', type: 'number', default: 0, required: true },
            { key: 'value', label: 'قيمة رسم الإذاعة', type: 'number', required: true }
        ]
    },
    'cheque-distr': {
        title: 'إذن دفع / شيك',
        category: 'financials',
        list: { method: 'POST', path: '/ChequeDistr/GetPaged', body: PAGED_BODY },
        add: { method: 'POST', path: '/ChequeDistr/Add' },
        update: { method: 'PUT', path: '/ChequeDistr/Update' },
        del: { method: 'DELETE', path: '/ChequeDistr/Delete/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'chequeNumber', label: 'رقم الشيك / الإذن' },
            { key: 'beneficiaryName', label: 'الجهة / المستفيد' },
            { key: 'price', label: 'المبلغ (ج.م)' },
            { key: 'chequeDate', label: 'التاريخ', type: 'date' }
        ],
        fields: [
            { key: 'paymentTypeId', label: 'طريقة الدفع (1=شيك / 2=إذن دفع)', type: 'number', default: 1, required: true },
            { key: 'chequeNumber', label: 'رقم الشيك / الإذن', type: 'text', required: true },
            { key: 'beneficiaryName', label: 'اسم الجهة المستفيدة', type: 'text', required: true },
            { key: 'price', label: 'المبلغ (ج.م)', type: 'number', required: true },
            { key: 'chequeDate', label: 'تاريخ الاستحقاق', type: 'date' }
        ]
    },
    'supply-storage': {
        title: 'توريدات الخزنة المركزية',
        category: 'financials',
        list: { method: 'POST', path: '/SupplyStorage/GetPaged', body: PAGED_BODY },
        add: { method: 'POST', path: '/SupplyStorage/Add' },
        update: { method: 'PUT', path: '/SupplyStorage/Update' },
        del: { method: 'DELETE', path: '/SupplyStorage/Delete/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'portfolioNumber', label: 'رقم الحافظة / الإيصال' },
            { key: 'userName', label: 'المستخدم / المحصل' },
            { key: 'publicAdministrationName', label: 'الإدارة العامة' },
            { key: 'rechargeCenterName', label: 'مركز الشحن / الفرع' },
            { key: 'totalAmount', label: 'المبلغ المورّد (ج.م)' },
            { key: 'dateLastPaid', label: 'تاريخ التوريد', type: 'date' },
            { key: 'sourceLabel', label: 'مصدر الربط' },
            { key: 'notes', label: 'ملاحظات' }
        ],
        fields: [
            { key: 'publicAdminId', label: 'الإدارة العامة', type: 'select', lookup: 'publicAdmins', required: false },
            { key: 'rechargeCenterName', label: 'مركز الشحن / الفرع', type: 'combo', lookup: 'rechargeCenters', required: true },
            { key: 'userName', label: 'اسم المحصل / المستخدم', type: 'combo', lookup: 'collectors', required: true },
            { key: 'totalAmount', label: 'المبلغ المورّد (ج.م)', type: 'number', required: true },
            { key: 'dateLastPaid', label: 'تاريخ التوريد', type: 'date', required: true },
            { key: 'portfolioNumber', label: 'رقم الحافظة / الإيصال', type: 'text' },
            { key: 'notes', label: 'ملاحظات التوريد', type: 'text' }
        ]
    },

    // 5. SuperAdmin, Settings, Pages & Help
    'charge-settings': {
        title: 'إعدادات الشحن المركزية (/setting/chargeSetting)',
        category: 'superadmin',
        singleton: true,
        list: { method: 'GET', path: '/ChargeSettings/Get/' },
        update: { method: 'PUT', path: '/ChargeSettings/Update' },
        columns: [
            { key: 'customerCardExpiry', label: 'صلاحية كارت العميل (يوم)' },
            { key: 'controlCardExpiry', label: 'صلاحية كارت التحكم (يوم)' },
            { key: 'collectionCardExpiry', label: 'صلاحية كارت التجميع (يوم)' },
            { key: 'friendlyThreshold', label: 'حد الرصيد الودود (ج.م)' },
            { key: 'billingDay', label: 'يوم المحاسبة الشهرية' },
            { key: 'highDebitLimit', label: 'أقصى حد مديونية (ج.م)' },
            { key: 'quiteTimeStartHour', label: 'بدء الوقت الودود' },
            { key: 'quiteTimeEndHour', label: 'انتهاء الوقت الودود' },
            { key: 'graceValue', label: 'فترة السماح' },
            { key: 'codyTariffAppliedDateForCustomer', label: 'تاريخ تطبيق تعريفة الكودي', type: 'date' },
            { key: 'cleaningFeeEffectiveDate', label: 'تاريخ تفعيل رسم النظافة', type: 'date' },
            { key: 'peakDebtActivationDate', label: 'تاريخ تفعيل دين الذروة', type: 'date' }
        ],
        fields: [
            { key: 'customerCardExpiry', label: 'صلاحية كارت العميل (أيام)', type: 'number' },
            { key: 'controlCardExpiry', label: 'صلاحية كارت التحكم (أيام)', type: 'number' },
            { key: 'collectionCardExpiry', label: 'صلاحية كارت التجميع (أيام)', type: 'number' },
            { key: 'friendlyThreshold', label: 'الرصيد الودود (ج.م)', type: 'number' },
            { key: 'billingDay', label: 'يوم المحاسبة', type: 'number' },
            { key: 'highDebitLimit', label: 'الحد الأقصى للمديونية (ج.م)', type: 'number' },
            { key: 'maxBalnceInsideMeter', label: 'أقصى رصيد داخل العداد', type: 'number' },
            { key: 'quiteTimeStartHour', label: 'بدء ساعات الوقت الودود (HH:mm)', type: 'text' },
            { key: 'quiteTimeEndHour', label: 'نهاية ساعات الوقت الودود (HH:mm)', type: 'text' },
            { key: 'graceValue', label: 'قيمة فترة السماح', type: 'number' },
            { key: 'noInstallationWithoutBatt', label: 'منع التركيب بدون بطارية', type: 'checkbox' },
            { key: 'installationByClearTampersCards', label: 'التركيب بكارت مسح التلاعب', type: 'checkbox' }
        ]
    },
    'admin-settings': {
        title: 'إعدادات المدير (/adminSetting)',
        category: 'superadmin',
        list: { method: 'GET', path: '/AdminSetting/GetAll' },
        add: { method: 'POST', path: '/AdminSetting/Add' },
        update: { method: 'PUT', path: '/AdminSetting/Update' },
        del: { method: 'DELETE', path: '/AdminSetting/Delete/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'key', label: 'المفتاح (Key)' },
            { key: 'value', label: 'القيمة (Value)' },
            { key: 'description', label: 'الوصف' }
        ],
        fields: [
            { key: 'key', label: 'اسم الإعداد (Key)', type: 'text', required: true },
            { key: 'value', label: 'القيمة', type: 'text', required: true },
            { key: 'description', label: 'الوصف والتوضيح', type: 'text' }
        ]
    },
    'general-pages': {
        title: 'الإعدادات العامة ومسميات الصفحات (/setting)',
        category: 'superadmin',
        list: { method: 'GET', path: '/pages/GetAll' },
        update: { method: 'PUT', path: '/pages/Update' },
        columns: [
            { key: 'id', label: 'ID' },
            { key: 'title', label: 'اسم الشاشة في المنظومة' },
            { key: 'displayName', label: 'الاسم الظاهر للمستخدم' },
            { key: 'isParent', label: 'القسم الأب (ID)' }
        ],
        fields: [
            { key: 'title', label: 'اسم الصفحة', type: 'text', required: true },
            { key: 'displayName', label: 'الاسم المخصص للعرض', type: 'text' },
            { key: 'isParent', label: 'معرف القسم الأب (فارغ = رئيسي)', type: 'number' }
        ]
    },
    'exceptional-privileges': {
        title: 'الصلاحيات الاستثنائية (/exceptional-privileges)',
        category: 'superadmin',
        list: { method: 'POST', path: '/ExceptionalPrivilege/GetPaged', body: PAGED_BODY },
        add: { method: 'POST', path: '/ExceptionalPrivilege/Add' },
        del: { method: 'DELETE', path: '/ExceptionalPrivilege/Delete/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'userName', label: 'المستخدم' },
            { key: 'privilegeName', label: 'الصلاحية الاستثنائية' },
            { key: 'reason', label: 'السبب / الملاحظات' }
        ],
        fields: [
            { key: 'userName', label: 'اسم المستخدم', type: 'text', required: true },
            { key: 'privilegeName', label: 'نوع الصلاحية الاستثنائية', type: 'text', required: true },
            { key: 'reason', label: 'الملاحظات / السبب', type: 'text' }
        ]
    },
    'public-admin-stop-charge': {
        title: 'إيقاف شحن إدارة عامة وتحديث الوحدات',
        category: 'superadmin',
        list: { method: 'POST', path: '/PublicAdminStopChargeSetting/GetPaged', body: PAGED_BODY },
        add: { method: 'POST', path: '/PublicAdminStopChargeSetting/Add' },
        toggle: { method: 'GET', path: '/PublicAdminStopChargeSetting/ActiveDeActive/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'publicAdministrationName', label: 'الإدارة العامة' },
            { key: 'isActive', label: 'مفعل (إيقاف الشحن / الضبط)', type: 'bool' },
            { key: 'notes', label: 'ملاحظات' }
        ],
        fields: [
            { key: 'publicAdministrationId', label: 'الإدارة العامة', type: 'select', lookup: 'publicAdmins', required: true },
            { key: 'notes', label: 'ملاحظات القرار', type: 'text' },
            { key: 'isActive', label: 'تفعيل الإعداد', type: 'checkbox', default: true }
        ]
    },
    'report-async-settings': {
        title: 'إعدادات التقارير غير المتزامنة',
        category: 'superadmin',
        list: { method: 'GET', path: '/ReportSettings/GetReportsConfig' },
        add: { method: 'POST', path: '/ReportSettings/AddReportConfig' },
        update: { method: 'POST', path: '/ReportSettings/UpdateReportConfig' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'reportName', label: 'اسم التقرير' },
            { key: 'isAsync', label: 'تشغيل في الخلفية (Async)', type: 'bool' },
            { key: 'thresholdRows', label: 'حد الصفوف' }
        ],
        fields: [
            { key: 'reportName', label: 'اسم التقرير / المسار', type: 'text', required: true },
            { key: 'isAsync', label: 'تفعيل المعالجة غير المتزامنة', type: 'checkbox', default: true },
            { key: 'thresholdRows', label: 'الحد الأقصى قبل التحويل للخلفية', type: 'number', default: 1000 }
        ]
    },
    'user-manual-config': {
        title: 'دليل المساعدة ومحتويات دليل المستخدم',
        category: 'help',
        list: { method: 'GET', path: '/UserManualConfig/GetAllModules' },
        add: { method: 'POST', path: '/UserManualConfig/AddDestinaiton' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'name', label: 'القسم / الوحدة' },
            { key: 'title', label: 'العنوان' },
            { key: 'description', label: 'الشرح / الرابط' }
        ],
        fields: [
            { key: 'title', label: 'عنوان الشرح', type: 'text', required: true },
            { key: 'name', label: 'اسم الوحدة', type: 'text', required: true },
            { key: 'description', label: 'المحتوى / التعليمات', type: 'textarea', required: true }
        ]
    },
    'module-video': {
        title: 'إدارة المحتوى المرئي والشروحات (/manage-visual-content)',
        category: 'help',
        list: { method: 'GET', path: '/ModuleVideo/GetAllModules' },
        add: { method: 'POST', path: '/ModuleVideo/Add' },
        update: { method: 'PUT', path: '/ModuleVideo/update/{id}' },
        columns: [
            { key: 'id', label: 'المعرف' },
            { key: 'moduleName', label: 'اسم الشاشة / الوحدة' },
            { key: 'videoUrl', label: 'رابط الفيديو / الشرح' }
        ],
        fields: [
            { key: 'moduleName', label: 'اسم الوحدة / الشاشة', type: 'text', required: true },
            { key: 'videoUrl', label: 'رابط الفيديو التعليمي', type: 'text', required: true }
        ]
    }
};

function readHierarchyCacheSafe() {
    try {
        const hPath = path.join(__dirname, 'meedco_hierarchy_cache.json');
        if (fs.existsSync(hPath)) {
            return JSON.parse(fs.readFileSync(hPath, 'utf8')) || {};
        }
    } catch (_) {}
    return {};
}

function raceTimeout(promise, ms = 2500, fallback = null) {
    return Promise.race([
        Promise.resolve(promise).catch(() => fallback),
        new Promise(resolve => setTimeout(() => resolve(fallback), ms))
    ]);
}

async function runPool(items, concurrency, worker) {
    const results = new Array(items.length);
    let idx = 0;
    const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
        while (idx < items.length) {
            const cur = idx++;
            results[cur] = await worker(items[cur], cur);
        }
    });
    await Promise.all(runners);
    return results;
}

/**
 * Permitted live hydrators when MEEDCO returns 401/403 on strict Admin-only GetAll/GetPaged
 */
async function hydrateFromPermittedMeedco(key, opts = {}) {
    try {
        switch (key) {
            case 'sectors': {
                const hc = readHierarchyCacheSafe();
                if (Array.isArray(hc.sectors) && hc.sectors.length) {
                    return hc.sectors.map(x => ({ ...x, isActive: x.isActive !== false }));
                }
                const r = await raceTimeout(uc.getSectorsDropdownLive(), 3000, null);
                return (r?.data || []).map(x => ({ ...x, isActive: x.isActive !== false }));
            }
            case 'public-admins': {
                const hc = readHierarchyCacheSafe();
                const cachedPubs = hc.pubAdminById ? Object.values(hc.pubAdminById) : [];
                if (cachedPubs.length > 0) {
                    return cachedPubs.map(p => {
                        const sec = hc.sectorById?.[String(p.sectorId)];
                        return {
                            ...p,
                            sectorName: p.sectorName || sec?.name || '',
                            isActive: p.isActive !== false
                        };
                    });
                }
                const secRes = await raceTimeout(uc.getSectorsDropdownLive(), 3000, null);
                const secs = secRes?.data || [];
                const rows = [];
                const batches = await runPool(secs, 6, async s => {
                    const pr = await raceTimeout(uc.getPublicAdminsDropdownLive(s.id), 2500, null);
                    return (pr?.data || []).map(p => ({ ...p, sectorId: s.id, sectorName: s.name, isActive: p.isActive !== false }));
                });
                for (const b of batches) if (b) rows.push(...b);
                return rows;
            }
            case 'sub-admins': {
                const hc = readHierarchyCacheSafe();
                const cachedSubs = hc.subAdminById ? Object.values(hc.subAdminById) : [];
                if (cachedSubs.length > 0) {
                    return cachedSubs.map(sb => {
                        const pub = hc.pubAdminById?.[String(sb.publicAdministrationId || sb.publicAdminId)];
                        const secId = sb.sectorId || pub?.sectorId;
                        const sec = hc.sectorById?.[String(secId)];
                        return {
                            ...sb,
                            sectorId: secId,
                            sectorName: sb.sectorName || pub?.sectorName || sec?.name || '',
                            publicAdministrationId: sb.publicAdministrationId || sb.publicAdminId || pub?.id,
                            publicAdministrationName: sb.publicAdministrationName || sb.publicAdminName || pub?.name || '',
                            isActive: sb.isActive !== false
                        };
                    });
                }
                const pubs = await hydrateFromPermittedMeedco('public-admins') || [];
                const rows = [];
                const subBatches = await runPool(pubs, 8, async p => {
                    const sr = await raceTimeout(uc.getSubAdminsDropdownLive(p.id), 2500, null);
                    return (sr?.data || []).map(sb => ({
                        ...sb,
                        sectorId: p.sectorId,
                        sectorName: p.sectorName,
                        publicAdministrationId: p.id,
                        publicAdministrationName: p.name,
                        isActive: sb.isActive !== false
                    }));
                });
                for (const b of subBatches) if (b) rows.push(...b);
                return rows;
            }
            case 'regions': {
                const store = readStore();
                const storedSubs = Array.isArray(store.modules?.['sub-admins']) && store.modules['sub-admins'].length
                    ? store.modules['sub-admins']
                    : null;
                const subs = storedSubs || (await hydrateFromPermittedMeedco('sub-admins')) || [];
                const rows = [];
                const batches = await runPool(subs.slice(0, 25), 8, async sb => {
                    const rr = await raceTimeout(uc.getRegionsDropdownLive(sb.id), 2200, null);
                    return (rr?.data || []).map(rg => ({
                        ...rg,
                        subAdministrationId: sb.id,
                        subAdministrationName: sb.name,
                        isActive: rg.isActive !== false
                    }));
                });
                for (const b of batches) if (b) rows.push(...b);
                return rows;
            }
            case 'dailies': {
                const store = readStore();
                const storedRegs = Array.isArray(store.modules?.['regions']) && store.modules['regions'].length
                    ? store.modules['regions']
                    : null;
                const regs = storedRegs || (await hydrateFromPermittedMeedco('regions')) || [];
                const rows = [];
                const batches = await runPool(regs.slice(0, 25), 8, async rg => {
                    const dr = await raceTimeout(uc.getDailysDropdownLive(rg.id), 2200, null);
                    return (dr?.data || []).map(d => ({
                        ...d,
                        regionId: rg.id,
                        regionName: rg.name,
                        isActive: d.isActive !== false
                    }));
                });
                for (const b of batches) if (b) rows.push(...b);
                return rows;
            }
            case 'commercial-sectors': {
                const fi = await uc.getCustomerFormInitLive();
                return (fi?.data?.commercialSectors || []).map(x => ({ ...x, isActive: x.isActive !== false }));
            }
            case 'purposes-use': {
                const fi = await uc.getCustomerFormInitLive();
                const csList = fi?.data?.commercialSectors || [];
                const rows = [];
                const batches = await Promise.all(csList.slice(0, 12).map(async cs => {
                    const r = await uc.getCustomerFormCascadeLive('purposesOfUse', { commercialSectorId: cs.id }).catch(() => null);
                    return (r?.data || r || []).map(p => ({ ...p, commercialSectorId: cs.id, commercialSectorName: cs.name, isActive: p.isActive !== false }));
                }));
                for (const b of batches) rows.push(...b);
                return rows;
            }
            case 'meter-companies': {
                const r = await uc.getMeterCompaniesWithCodeLive();
                return (r?.companies || []).map(x => ({ ...x, isActive: x.isActive !== false }));
            }
            case 'meter-types': {
                const mcRes = await uc.getMeterCompaniesWithCodeLive();
                const mcs = mcRes?.companies || [];
                const rows = [];
                const batches = await Promise.all(mcs.map(async mc => {
                    const tr = await uc.getMeterTypesForCompany(mc.id);
                    return (tr?.data || []).map(t => ({
                        ...t,
                        meterCompanyId: mc.id,
                        meterCompanyName: mc.name,
                        singleTripleName: /ثلاث/i.test(t.name || '') ? 'ثلاثي الأوجه' : 'أحادي الأوجه'
                    }));
                }));
                for (const b of batches) rows.push(...b);
                return rows;
            }
            case 'activities': {
                const fi = await uc.getCustomerFormInitLive();
                return (fi?.data?.activities || []).map(x => ({ ...x, customerTypeName: 'صغار / كبار', isActive: x.isActive !== false }));
            }
            case 'place-descriptions': {
                const r = await uc.apiMeedcoRequest('/placeDescription/GetByCustomerTypeIds', 'POST', [46, 47]).catch(() => null);
                return extractList(r).map(x => ({ ...x, isActive: x.isActive !== false }));
            }
            case 'technicians-list': {
                const r = await uc.apiMeedcoRequest('/Technicians/getSpecificDropDown', 'GET');
                return extractList(r).map(x => ({ ...x, isActive: x.isActive !== false }));
            }
            case 'technician-roles': {
                const r = await uc.apiMeedcoRequest('/TechniciansRolesTypes/GetAllJobSelectDropDown', 'GET');
                return extractList(r).map(x => ({ ...x, isActive: true }));
            }
            case 'examiners': {
                const r = await uc.apiMeedcoRequest('/Examiners/getDropDown', 'GET');
                return extractList(r).map(x => ({ ...x, isActive: true }));
            }
            case 'contracting-companies': {
                const r = await uc.apiMeedcoRequest('/ContractingCompany/GetAllDropdown', 'GET');
                return extractList(r);
            }
            case 'alerts': {
                const r = await uc.apiMeedcoRequest('/Alert/GetAllTillNow', 'GET');
                return extractList(r);
            }
            case 'customize-abuses': {
                const r = await uc.apiMeedcoRequest('/CustomizeAbuses/GetAbuseTypesDropDown', 'GET');
                return extractList(r).map(x => ({ ...x, abuseTypeName: x.name || x.abuseTypeName }));
            }
            case 'meter-prices': {
                return await hydrateMeterPricesFromMeedco();
            }
            case 'meter-check-status': {
                const r = await uc.apiMeedcoRequest('/BigList/GetTrafficStatusDropDown', 'GET').catch(() => null);
                const list = extractList(r);
                return list.map(x => ({
                    id: x.id,
                    name: x.name || x.title || '-',
                    isActive: x.isActive !== false,
                    sourceLabel: 'المنظومة المركزية (مباشر) ✓'
                }));
            }
            case 'meter-logs': {
                return await hydrateLiveMeterLogsFromMeedco();
            }
            case 'fees': {
                const ds = readDebtsStoreSafe();
                return Array.isArray(ds.fees) ? ds.fees : [];
            }
            case 'cleaning-exceptions': {
                const ds = readDebtsStoreSafe();
                return Array.isArray(ds.cleaningExceptions) ? ds.cleaningExceptions : [];
            }
            case 'peak-debt-settings': {
                const ds = readDebtsStoreSafe();
                if (Array.isArray(ds.peakDebtRules)) return ds.peakDebtRules;
                return [];
            }
            case 'supply-storage': {
                return await hydrateLiveSupplyStorageFromMeedco(opts);
            }
            default:
                return null;
        }
    } catch (_) {
        return null;
    }
}

async function hydrateMeterPricesFromMeedco() {
    const store = readStore();
    const prevRows = Array.isArray(store.modules?.['meter-prices']) ? store.modules['meter-prices'] : [];
    const existingRows = prevRows.filter(r => r && (Number(r.initialChargeValue) > 0 || Number(r.price) > 0 || r._manualEdit));
    const lastHydratedAt = Date.parse(store.meta?.['meter-prices']?.lastHydratedAt || '');
    if (existingRows.length >= 15 && Number.isFinite(lastHydratedAt) && (Date.now() - lastHydratedAt < 900000)) {
        return existingRows;
    }

    await uc.ensureValidSession().catch(() => {});
    const [fiR, mcR] = await Promise.all([
        uc.getCustomerFormInitLive().catch(() => null),
        uc.getMeterCompaniesWithCodeLive().catch(() => null)
    ]);
    const activities = Array.isArray(fiR?.data?.activities) ? fiR.data.activities : [];
    const subTypes = Array.isArray(fiR?.data?.subscribtionTypes) ? fiR.data.subscribtionTypes : [];
    const companies = Array.isArray(mcR?.companies) ? mcR.companies : [];
    const firstMc = companies[0];
    const mtRes = firstMc ? await uc.getMeterTypesForCompany(firstMc.id).catch(() => null) : null;
    const meterTypes = (mtRes?.data || []).map(t => ({
        ...t,
        meterCompanyId: firstMc.id,
        meterCompanyName: firstMc.name
    }));

    const byKey = new Map();
    const makeKey = (a, s, m) => `${String(a || '')}::${String(s || '')}::${String(m || '')}`;
    existingRows.forEach(r => {
        byKey.set(makeKey(r.activityId, r.subscribtionTypeId, r.meterTypeId), r);
    });

    // Query ALL real live MEEDCO activities via getCustomerFormCascadeLive('initialCharge')
    // (uses exact MEEDCO DTO: { MeterTypeId, ActivityId, SubscriptionTypeId } -> 200 OK!)
    const targetSubIds = [49].filter(id => subTypes.some(st => Number(st.id) === id));
    const effSubTypes = targetSubIds.length ? subTypes.filter(st => targetSubIds.includes(Number(st.id))) : subTypes.slice(0, 1);
    const effTypes = meterTypes.slice(0, 2); // أحادي 2022 + ثلاثي 2022

    const tasks = [];
    for (const act of activities) {
        for (const st of effSubTypes) {
            for (const mt of effTypes) {
                const k = makeKey(act.id, st.id, mt.id);
                if (byKey.has(k)) continue;
                tasks.push({ act, st, mt, k });
            }
        }
    }

    // Run in fast parallel chunks of 15 (finishes all 21 activities in ~2-3s)
    for (let i = 0; i < tasks.length; i += 15) {
        const chunk = tasks.slice(i, i + 15);
        await Promise.all(chunk.map(async ({ act, st, mt, k }) => {
            try {
                const res = await uc.getCustomerFormCascadeLive('initialCharge', {
                    activityId: act.id,
                    meterId: mt.id,
                    subscribtionTypeId: Number(st.id) || 49
                }).catch(() => null);
                if (res && res.success && res.data && Number(res.data._status) === 200) {
                    const initVal = Number(res.data.value ?? 0) || 0;
                    const compObj = companies.find(c => String(c.id) === String(mt.meterCompanyId || '')) || firstMc || { id: '', name: '-' };
                    byKey.set(k, {
                        id: `MP-${String(act.id).slice(0, 6)}-${st.id}-${String(mt.id).slice(0, 6)}`,
                        activityId: act.id,
                        activityName: act.name,
                        subscribtionTypeId: Number(st.id),
                        subscribtionTypeName: String(st.name || '').trim(),
                        meterCompanyId: compObj.id,
                        meterCompanyName: mt.meterCompanyName || compObj.name || '-',
                        meterTypeId: mt.id,
                        meterTypeName: mt.name,
                        price: 0,
                        initialChargeValue: initVal,
                        numberOfInstallments: 1,
                        isAddCardPrice: true,
                        isAddInitialCharge: Boolean(res.data.isAddInitialCharge || initVal > 0),
                        sourceLabel: 'المنظومة الأساسية (مباشر) ✓',
                        _pendingSync: false
                    });
                }
            } catch (_) {}
        }));
    }

    return Array.from(byKey.values());
}

async function queryLiveMeterInitialCharge(params = {}) {
    const activityId = params.activityId;
    const meterId = params.meterTypeId || params.meterId;
    const subscribtionTypeId = Number(params.subscribtionTypeId || 49);
    if (!activityId || !meterId) {
        return { success: false, message: 'يرجى تحديد النشاط ونوع العداد أولاً' };
    }
    await uc.ensureValidSession().catch(() => {});
    const res = await uc.getCustomerFormCascadeLive('initialCharge', {
        activityId,
        meterId,
        subscribtionTypeId
    }).catch(e => ({ success: false, message: e.message }));

    const lookups = await getAllLookups().catch(() => ({}));
    const act = (lookups.activities || []).find(a => String(a.id) === String(activityId));
    const st = (lookups.subscriptionTypes || []).find(s => Number(s.id) === subscribtionTypeId);
    const mt = (lookups.meterTypes || []).find(m => String(m.id) === String(meterId));
    const mc = (lookups.meterCompanies || []).find(c => String(c.id) === String(params.meterCompanyId || mt?.meterCompanyId || ''));

    const ok = Boolean(res && res.success && res.data && Number(res.data._status) === 200);
    const initialChargeValue = ok ? (Number(res.data.value ?? 0) || 0) : 0;
    const meterPrice = Number(params.price || 0) || 0;
    const row = {
        id: `MP-${String(activityId).slice(0, 6)}-${subscribtionTypeId}-${String(meterId).slice(0, 6)}`,
        activityId,
        activityName: act?.name || params.activityName || '-',
        subscribtionTypeId,
        subscribtionTypeName: st?.name || params.subscribtionTypeName || String(subscribtionTypeId),
        meterCompanyId: mc?.id || params.meterCompanyId || '',
        meterCompanyName: mc?.name || mt?.meterCompanyName || params.meterCompanyName || '-',
        meterTypeId: meterId,
        meterTypeName: mt?.name || params.meterTypeName || '-',
        price: meterPrice,
        initialChargeValue,
        numberOfInstallments: Number(params.numberOfInstallments || 1),
        isAddCardPrice: params.isAddCardPrice !== false,
        isAddInitialCharge: ok ? Boolean(res.data.isAddInitialCharge || initialChargeValue > 0) : Boolean(params.isAddInitialCharge),
        sourceLabel: ok ? 'المنظومة الأساسية (مباشر) ✓' : 'تعذر الاتصال بالمنظومة',
        _pendingSync: !ok,
        _manualEdit: Boolean(params.saveToList && meterPrice > 0)
    };

    if (params.saveToList) {
        const store = readStore();
        if (!store.modules) store.modules = {};
        const list = Array.isArray(store.modules['meter-prices']) ? store.modules['meter-prices'] : [];
        const idx = list.findIndex(r =>
            String(r.id) === String(row.id)
            || (String(r.activityId) === String(activityId) && Number(r.subscribtionTypeId) === subscribtionTypeId && String(r.meterTypeId) === String(meterId))
        );
        if (idx >= 0) list[idx] = { ...list[idx], ...row, price: Number(params.price ?? list[idx].price ?? row.price) };
        else list.unshift(row);
        store.modules['meter-prices'] = list;
        writeStore(store);
    }

    return {
        success: ok || Boolean(params.saveToList),
        live: ok,
        message: ok
            ? `تم جلب الشحنة المبدئية الحية من المنظومة: ${initialChargeValue.toLocaleString()} ج.م`
            : (res?.message || 'تعذر الاتصال بخادم المنظومة'),
        data: row,
        raw: res?.data || null
    };
}

async function hydrateLiveMeterLogsFromMeedco() {
    const store = readStore();
    const prevSaved = Array.isArray(store.modules?.['meter-logs']) ? store.modules['meter-logs'] : [];
    const liveOnlyPrev = prevSaved.filter(r => r && r._liveMeedco === true);
    const lastHydratedAt = Date.parse(store.meta?.['meter-logs']?.lastHydratedAt || '');
    if (liveOnlyPrev.length >= 20 && Number.isFinite(lastHydratedAt) && (Date.now() - lastHydratedAt < 600000)) {
        return liveOnlyPrev;
    }

    await uc.ensureValidSession().catch(() => {});
    const byId = new Map();
    liveOnlyPrev.forEach(r => byId.set(String(r.id), r));

    // Fetch real live MEEDCO meter movements (/Customer/GetCustomerMeterMovements/) directly by customerId GUID (fast 300ms!)
    let seedCustomers = [];
    try {
        const custStorePath = path.join(__dirname, 'customers_store.json');
        if (fs.existsSync(custStorePath)) {
            const arr = JSON.parse(fs.readFileSync(custStorePath, 'utf8'));
            if (Array.isArray(arr)) {
                seedCustomers = arr
                    .filter(c => c && c.id && /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(String(c.id)) && c.meterNumber && /^\d{5,}$/.test(String(c.meterNumber).trim()))
                    .slice(0, 5);
            }
        }
    } catch (_) {}

    if (seedCustomers.length > 0) {
        await Promise.all(seedCustomers.map(async (c) => {
            try {
                const mv = await uc.apiMeedcoRequest('/Customer/GetCustomerMeterMovements/', 'POST', {
                    customerId: String(c.id),
                    code: String(c.code || '')
                }, false, 7000).catch(() => null);
                const moves = Array.isArray(mv?.data?.meterMoves) ? mv.data.meterMoves : [];
                const cName = mv?.data?.name || mv?.data?.customerName || c.name || '-';
                moves.slice(0, 30).forEach((m, i) => {
                    const id = String(m.id || `LM-${c.meterNumber}-${i}`);
                    byId.set(id, {
                        id,
                        meterNumber: m.meterNumber || c.meterNumber,
                        customerName: cName,
                        actionName: `${m.changeType || m.operationName || 'حركة عداد'}${m.status ? ` (${m.status})` : ''}`,
                        amount: Number(m.chargeValue ?? m.amount ?? m.rechargeAmount ?? 0) || 0,
                        receiptNumber: m.recieptNumber || m.receiptNumber || '-',
                        userName: m.changerName || m.userName || m.createdByName || m.rechargeCenterCode || '-',
                        sourceLabel: 'المنظومة الأساسية (مباشر) ✓',
                        createdDate: m.moveDate || m.creationDate || m.chargeDate || '',
                        _liveMeedco: true
                    });
                });
            } catch (_) {}
        }));
    }

    const rows = Array.from(byId.values());
    rows.sort((a, b) => String(b.createdDate || '').localeCompare(String(a.createdDate || '')));
    return rows.slice(0, 500);
}

async function queryLiveMeterLogs(queryStr) {
    const q = String(queryStr || '').trim();
    if (!q) return { success: false, message: 'يرجى إدخال رقم العداد أو كود المشترك' };

    await uc.ensureValidSession().catch(() => {});
    const logs = [];
    let customer = null;

    if (typeof uc.getCustomerMeterMovementsLive === 'function') {
        const mv = await uc.getCustomerMeterMovementsLive(q).catch(() => null);
        if (mv && mv.success && mv.data) {
            customer = mv.data;
            const meterNo = mv.data.meterNumber || q;
            const custName = mv.data.name || mv.data.customerName || '-';
            const moves = Array.isArray(mv.data.meterMoves) ? mv.data.meterMoves : [];
            moves.forEach((m, i) => {
                logs.push({
                    id: String(m.id || `LM-${meterNo}-${i}`),
                    meterNumber: m.meterNumber || meterNo,
                    customerName: custName,
                    actionName: `${m.changeType || m.operationName || 'حركة عداد'}${m.status ? ` (${m.status})` : ''}`,
                    amount: Number(m.chargeValue ?? m.amount ?? m.rechargeAmount ?? 0) || 0,
                    receiptNumber: m.recieptNumber || m.receiptNumber || '-',
                    userName: m.changerName || m.userName || m.createdByName || m.rechargeCenterCode || '-',
                    sourceLabel: 'المنظومة الأساسية (مباشر) ✓',
                    createdDate: m.moveDate || m.creationDate || m.chargeDate || '',
                    _liveMeedco: true
                });
            });
        }
    }

    const custId = customer?.id || customer?.customerId || '';
    const meterNo = customer?.meterNumber || q;
    const custName = customer?.name || customer?.customerName || '-';

    if (custId) {
        const readRes = await uc.apiMeedcoRequest('/CustomerMeterTransaction/GetCustomerMeterRead/' + encodeURIComponent(custId), 'GET').catch(() => null);
        const reads = extractList(readRes);
        reads.forEach((rd, i) => {
            logs.push({
                id: `LR-${rd.id || i}-${meterNo}`,
                meterNumber: rd.meterNumber || meterNo,
                customerName: custName,
                actionName: `قراءة عداد (رصيد: ${rd.balance ?? rd.currentBalance ?? '-'} | تتابع: ${rd.chargeSequence ?? rd.sequence ?? '-'})`,
                amount: Number(rd.balance ?? rd.totalConsumption ?? 0) || 0,
                receiptNumber: '-',
                userName: rd.userName || '-',
                sourceLabel: 'قراءة عداد من المنظومة ✓',
                createdDate: rd.readDate || rd.creationDate || '',
                _liveMeedco: true
            });
        });
    }

    if (logs.length > 0) {
        const store = readStore();
        if (!store.modules) store.modules = {};
        const prev = (Array.isArray(store.modules['meter-logs']) ? store.modules['meter-logs'] : []).filter(r => r && r._liveMeedco === true);
        const byId = new Map();
        logs.forEach(l => byId.set(String(l.id), l));
        prev.forEach(l => { if (l && !byId.has(String(l.id))) byId.set(String(l.id), l); });
        store.modules['meter-logs'] = Array.from(byId.values()).slice(0, 500);
        writeStore(store);
    }

    return {
        success: logs.length > 0 || Boolean(customer),
        customer,
        count: logs.length,
        message: logs.length
            ? `تم جلب ${logs.length} حركة وسجل حي مباشر للعداد (${meterNo}) من المنظومة الأساسية`
            : (customer ? `تم العثور على المشترك (${custName}) ولكن لا توجد حركات مسجلة لهذا العداد` : `لم يتم العثور على سجلات للرقم (${q}) في المنظومة الأساسية`),
        data: logs
    };
}

function enrichAdminPayloadLabels(moduleKey, cleanPayload) {
    if (moduleKey !== 'meter-prices') return cleanPayload;
    const p = { ...(cleanPayload || {}) };
    const lk = _lookupsCache || {};
    if (p.activityId && !p.activityName) {
        const a = (lk.activities || []).find(x => String(x.id) === String(p.activityId));
        if (a) p.activityName = a.name;
    }
    if (p.subscribtionTypeId !== undefined && !p.subscribtionTypeName) {
        const s = (lk.subscriptionTypes || []).find(x => String(x.id) === String(p.subscribtionTypeId));
        if (s) p.subscribtionTypeName = s.name;
    }
    if (p.meterCompanyId && !p.meterCompanyName) {
        const c = (lk.meterCompanies || []).find(x => String(x.id) === String(p.meterCompanyId));
        if (c) p.meterCompanyName = c.name;
    }
    if (p.meterTypeId && !p.meterTypeName) {
        const t = (lk.meterTypes || []).find(x => String(x.id) === String(p.meterTypeId));
        if (t) p.meterTypeName = t.name;
    }
    p.sourceLabel = p.sourceLabel || 'سجل تطبيقك المحلي';
    return p;
}

const PORTFOLIOS_STORE_PATH = path.join(__dirname, 'supply_portfolios_store.json');

function readPortfoliosStoreSafe() {
    try {
        if (fs.existsSync(PORTFOLIOS_STORE_PATH)) {
            const parsed = JSON.parse(fs.readFileSync(PORTFOLIOS_STORE_PATH, 'utf8'));
            return Array.isArray(parsed) ? parsed : [];
        }
    } catch (_) {}
    return [];
}

function writePortfoliosStoreSafe(items) {
    try {
        fs.writeFileSync(PORTFOLIOS_STORE_PATH, JSON.stringify(Array.isArray(items) ? items : [], null, 2), 'utf8');
        return true;
    } catch (_) {
        return false;
    }
}

function resolvePublicAdminMeta(pubId, branchName) {
    const cfg = typeof uc.getMeedcoConfig === 'function' ? (uc.getMeedcoConfig() || {}) : {};
    const store = readStore();
    const cachedAdmins = Array.isArray(store.modules?.['public-admins']) ? store.modules['public-admins'] : [];
    const targetId = String(pubId || cfg.publicAdministrationId || cfg.publicAdminId || '').trim();
    const matched = cachedAdmins.find(a => String(a.id) === targetId)
        || (branchName ? cachedAdmins.find(a => String(a.name || '').includes(String(branchName).replace(/^هندسة\s*/, '').trim())) : null)
        || cachedAdmins[0];
    return {
        id: targetId || (matched?.id ? String(matched.id) : ''),
        name: matched?.name || cfg.publicAdminName || cfg.subAdminName || 'الإدارة العامة المختصة'
    };
}

function buildSupplyRowFromPortfolio(p, idx = 0) {
    if (!p) return null;
    const pubMeta = resolvePublicAdminMeta(p.publicAdminId, p.branch);
    const amount = Number(p.totalCash ?? p.totalAmount ?? p.totalSystems ?? 0);
    return {
        id: p.id || p.portfolioNumber || `SP-${Date.now()}-${idx}`,
        portfolioNumber: p.portfolioNumber || p.id || '',
        publicAdminId: p.publicAdminId || pubMeta.id || '',
        publicAdministrationName: p.publicAdministrationName || pubMeta.name || '-',
        rechargeCenterName: p.rechargeCenterName || p.branch || '-',
        userName: p.userName || '-',
        totalAmount: Math.round(amount * 100) / 100,
        dateLastPaid: p.date || p.dateLastPaid || '',
        sourceLabel: p.sourceLabel || 'حافظة توريد ⇄ الخزينة المركزية',
        notes: p.notes || (Number(p.totalSystems || 0) > 0 ? `مطابقة برامج: ${Number(p.totalSystems).toFixed(2)} ج.م` : ''),
        _linkedPortfolioId: p.id || '',
        _pendingSync: p._pendingSync !== undefined ? Boolean(p._pendingSync) : true
    };
}

function parsePaymentTimeToYmd(rawTime) {
    const clean = String(rawTime || '').replace(/[\u200e\u200f\u202a-\u202e]/g, '').trim();
    if (!clean) return '';
    const iso = clean.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
    const dmy = clean.match(/(\d{1,2})\s*[\/\-]\s*(\d{1,2})\s*[\/\-]\s*(\d{4})/);
    if (dmy) {
        return `${dmy[3]}-${String(dmy[2]).padStart(2, '0')}-${String(dmy[1]).padStart(2, '0')}`;
    }
    return '';
}

function normalizeBranchLabel(str) {
    return String(str || '')
        .replace(/^\d+\s*-->\s*/, '')
        .replace(/^هندسة\s*/, '')
        .replace(/^مركز شحن\s*/, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function hydrateSupplyStorageFromLocalAndPortfolios() {
    const store = readStore();
    const localRows = Array.isArray(store.modules?.['supply-storage']) ? store.modules['supply-storage'] : [];
    const portfolios = readPortfoliosStoreSafe();
    const portfolioRows = portfolios.map((p, i) => buildSupplyRowFromPortfolio(p, i)).filter(Boolean);
    return mergeSupplyStorageRows([], localRows, portfolioRows);
}

async function hydrateLiveSupplyStorageFromMeedco(opts = {}) {
    const store = readStore();
    const localRows = Array.isArray(store.modules?.['supply-storage']) ? store.modules['supply-storage'] : [];
    const portfolios = readPortfoliosStoreSafe();
    const portfolioRows = portfolios.map((p, i) => buildSupplyRowFromPortfolio(p, i)).filter(Boolean);

    let liveDerivedRows = [];
    try {
        const cfg = typeof uc.getMeedcoConfig === 'function' ? (uc.getMeedcoConfig() || {}) : {};
        const today = new Date().toISOString().slice(0, 10);
        const defaultFrom = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
        const fromDate = String(opts.from || defaultFrom).slice(0, 10);
        const toDate = String(opts.to || today).slice(0, 10);
        const pubId = cfg.publicAdministrationId || cfg.publicAdminId || null;
        const pubMeta = resolvePublicAdminMeta(pubId, cfg.subAdminName || cfg.rechargeCenterName);
        const targetBranch = normalizeBranchLabel(cfg.subAdminName || cfg.rechargeCenterName || '');

        const dayBucketMap = new Map();
        const ingestUsersList = (usersList, fallbackYmd) => {
            for (const u of (Array.isArray(usersList) ? usersList : [])) {
                const collectorName = String(u?.userName || '').replace(/\s+/g, ' ').trim();
                if (!collectorName) continue;
                const items = Array.isArray(u?.items) ? u.items : [];
                if (items.length > 0) {
                    for (const it of items) {
                        const itSub = normalizeBranchLabel(it?.subAdmin || '');
                        if (targetBranch && itSub && itSub !== targetBranch && !itSub.includes(targetBranch) && !targetBranch.includes(itSub)) {
                            continue;
                        }
                        const ymd = parsePaymentTimeToYmd(it?.paymentTime) || fallbackYmd;
                        if (ymd < fromDate || ymd > toDate) continue;
                        const key = `${ymd}::${collectorName}`;
                        let bucket = dayBucketMap.get(key);
                        if (!bucket) {
                            bucket = {
                                ymd,
                                collectorName,
                                branchName: it?.subAdmin || cfg.rechargeCenterName || targetBranch || '-',
                                totalAmount: 0,
                                cashAmount: 0,
                                count: 0
                            };
                            dayBucketMap.set(key, bucket);
                        }
                        const amt = Number(it?.amount || 0);
                        bucket.totalAmount += amt;
                        if (/نقد/i.test(String(it?.paymentType || 'نقدى'))) {
                            bucket.cashAmount += amt;
                        }
                        bucket.count += 1;
                    }
                } else if (Number(u?.totalAmount || 0) > 0 && fallbackYmd >= fromDate && fallbackYmd <= toDate) {
                    const key = `${fallbackYmd}::${collectorName}`;
                    if (!dayBucketMap.has(key)) {
                        dayBucketMap.set(key, {
                            ymd: fallbackYmd,
                            collectorName,
                            branchName: cfg.rechargeCenterName || targetBranch || '-',
                            totalAmount: Number(u.totalAmount || 0),
                            cashAmount: Number(u.totalAmount || 0),
                            count: Number(u.rechargesCount || 0)
                        });
                    }
                }
            }
        };

        const rss = require('./reportSyncService');
        const hasExplicitRange = Boolean(opts.from || opts.to);
        if (rss && typeof rss.fetchMeedcoDailySales === 'function') {
            if (hasExplicitRange) {
                const sales = await raceTimeout(
                    rss.fetchMeedcoDailySales(fromDate, toDate, {
                        publicAdminId: pubId,
                        force: Boolean(opts.force)
                    }),
                    45000,
                    null
                );
                ingestUsersList(sales?.users, toDate);
            } else {
                // Default fast path: fetch today live (or short-TTL cache) + fold recent cached days in range
                const todaySales = await raceTimeout(
                    rss.fetchMeedcoDailySales(today, today, {
                        publicAdminId: pubId,
                        force: Boolean(opts.force)
                    }),
                    35000,
                    null
                );
                ingestUsersList(todaySales?.users, today);

                const cacheDir = path.join(__dirname, 'reports_cache');
                for (let offset = 1; offset <= 2; offset++) {
                    const ymd = new Date(Date.now() - offset * 86400000).toISOString().slice(0, 10);
                    const cFile = path.join(cacheDir, `meedco_${ymd}.json`);
                    let dayUsers = null;
                    try {
                        if (fs.existsSync(cFile)) {
                            const parsed = JSON.parse(fs.readFileSync(cFile, 'utf8'));
                            dayUsers = parsed?.data?.users || parsed?.users || null;
                        }
                    } catch (_) {}
                    if (!dayUsers) {
                        const prevSales = await raceTimeout(
                            rss.fetchMeedcoDailySales(ymd, ymd, { publicAdminId: pubId, force: false }),
                            25000,
                            null
                        );
                        dayUsers = prevSales?.users || null;
                    }
                    if (Array.isArray(dayUsers)) ingestUsersList(dayUsers, ymd);
                }
            }
        }

        liveDerivedRows = Array.from(dayBucketMap.values())
            .filter(b => b.count > 0 || b.totalAmount > 0)
            .map((b, i) => {
                const slug = Buffer.from(b.collectorName, 'utf8').toString('hex').slice(0, 10);
                return {
                    id: `MEEDCO-SS-${b.ymd}-${slug}-${i}`,
                    portfolioNumber: `MEEDCO-${b.ymd.replace(/-/g, '')}-${b.count}`,
                    publicAdminId: pubId || '',
                    publicAdministrationName: pubMeta.name || cfg.publicAdminName || '-',
                    rechargeCenterName: cfg.rechargeCenterName || b.branchName || '-',
                    userName: b.collectorName,
                    totalAmount: Math.round(b.totalAmount * 100) / 100,
                    dateLastPaid: b.ymd,
                    sourceLabel: 'توريد وتحصيل فعلي ⇄ المنظومة ✓',
                    notes: `فعلي من المنظومة (${b.count} شحنة | نقدي: ${(Math.round(b.cashAmount * 100) / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })} ج.م)`,
                    _liveMeedcoDerived: true,
                    _pendingSync: false
                };
            });
    } catch (e) {
        console.warn('[SupplyStorage] Live hydration warning:', e.message);
    }

    const deletedIds = new Set((store.meta?.['supply-storage']?.deletedIds || []).map(String));
    const merged = mergeSupplyStorageRows(liveDerivedRows, localRows.filter(r => r && !r._liveMeedcoDerived), portfolioRows)
        .filter(r => !deletedIds.has(String(r.id)));
    return merged;
}

async function querySupplyRequiredAmountLive(payload = {}) {
    try {
        await raceTimeout(uc.ensureValidSession(), 3000, null);
        const cfg = typeof uc.getMeedcoConfig === 'function' ? (uc.getMeedcoConfig() || {}) : {};
        const dateLastPaid = String(payload.dateLastPaid || new Date().toISOString().slice(0, 10)).slice(0, 10);
        const publicAdministrationId = payload.publicAdministrationId || payload.publicAdminId || cfg.publicAdministrationId || cfg.publicAdminId || null;
        const rechargeCenterId = payload.rechargeCenterId || cfg.rechargeCenterId || null;
        let userId = String(payload.userId || '').trim();
        const userNameTarget = String(payload.userName || '').replace(/\s+/g, ' ').trim();

        if (!userId && userNameTarget) {
            try {
                const uCachePath = path.join(__dirname, 'meedco_users_cache.json');
                if (fs.existsSync(uCachePath)) {
                    const cached = JSON.parse(fs.readFileSync(uCachePath, 'utf8'));
                    if (Array.isArray(cached)) {
                        const hit = cached.find(u => String(u?.name || u?.fullName || u?.userName || '').replace(/\s+/g, ' ').trim() === userNameTarget);
                        if (hit?.id) userId = String(hit.id);
                    }
                }
            } catch (_) {}
            if (!userId) {
                const uRes = await uc.apiMeedcoRequest('/Users/GetDropDownChargesUserOnly', 'POST', {
                    pageSize: 500, pageNumber: 1, searchCriteria: userNameTarget, filter: { searchCriteria: userNameTarget }
                }, false, 6000).catch(() => null);
                const arr = Array.isArray(uRes?.data) ? uRes.data : [];
                const hit = arr.find(u => String(u?.name || '').replace(/\s+/g, ' ').trim() === userNameTarget)
                    || arr.find(u => String(u?.name || '').includes(userNameTarget))
                    || arr[0];
                if (hit?.id) userId = String(hit.id);
            }
        }

        if (!userId) {
            return { success: false, amount: 0, message: 'لم يتم العثور على معرف المستخدم في المنظومة الأساسية.' };
        }

        const res = await uc.apiMeedcoRequest('/SupplyStorage/GetLastPaiedAmount', 'POST', {
            dateLastPaid,
            userId,
            rechargeCenterId,
            publicAdministrationId
        }, false, 15000).catch(e => ({ status: 500, message: e.message }));

        if (isOkStatus(res)) {
            const amount = Number(res.data ?? 0) || 0;
            return {
                success: true,
                amount: Math.round(amount * 100) / 100,
                userId,
                userName: userNameTarget,
                dateLastPaid,
                message: `المبلغ المطلوب توريده من المنظومة: ${amount.toLocaleString('en-US', { minimumFractionDigits: 2 })} ج.م`
            };
        }
        return {
            success: false,
            amount: 0,
            message: res?.message || 'تعذر جلب المبلغ المطلوب من الخزنة المركزية.'
        };
    } catch (e) {
        return { success: false, amount: 0, message: e.message };
    }
}

function mergeSupplyStorageRows(liveRows = [], localRows = [], portfolioRows = []) {
    const byKey = new Map();
    const makeKeys = (r) => {
        const keys = [];
        if (r?.id !== undefined && r?.id !== null && String(r.id).trim() !== '') keys.push('id:' + String(r.id).trim());
        if (r?._linkedPortfolioId) keys.push('pid:' + String(r._linkedPortfolioId).trim());
        if (r?.portfolioNumber && String(r.portfolioNumber).trim() !== '' && String(r.portfolioNumber).trim() !== '-') {
            keys.push('pno:' + String(r.portfolioNumber).trim().toLowerCase());
        }
        return keys;
    };
    const upsert = (row, preferIncoming = false) => {
        if (!row) return;
        const keys = makeKeys(row);
        let existing = null;
        for (const k of keys) {
            if (byKey.has(k)) { existing = byKey.get(k); break; }
        }
        if (existing) {
            if (preferIncoming) {
                Object.assign(existing, {
                    ...existing,
                    ...row,
                    publicAdministrationName: row.publicAdministrationName && row.publicAdministrationName !== '-' ? row.publicAdministrationName : existing.publicAdministrationName,
                    portfolioNumber: row.portfolioNumber || existing.portfolioNumber,
                    sourceLabel: row.sourceLabel || existing.sourceLabel
                });
            }
        } else {
            const normalized = {
                ...row,
                id: row.id || row.portfolioNumber || `SS-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                publicAdministrationName: row.publicAdministrationName || resolvePublicAdminMeta(row.publicAdminId || row.publicAdministrationId, row.rechargeCenterName).name,
                sourceLabel: row.sourceLabel || (row._pendingSync === false ? 'خادم المنظومة المركزي ✓' : 'الخزينة المركزية المحلية')
            };
            keys.forEach(k => byKey.set(k, normalized));
            if (keys.length === 0) byKey.set('idx:' + byKey.size, normalized);
        }
    };

    (liveRows || []).forEach(r => upsert({ ...r, _pendingSync: false, sourceLabel: r.sourceLabel || 'خادم المنظومة المركزي ✓' }, true));
    (localRows || []).forEach(r => upsert(r, Boolean(r._pendingSync)));
    (portfolioRows || []).forEach(r => upsert(r, false));

    const unique = Array.from(new Set(byKey.values()));
    unique.sort((a, b) => String(b.dateLastPaid || '').localeCompare(String(a.dateLastPaid || '')));
    return unique;
}

function normalizeSupplyStoragePayload(cleanPayload) {
    const p = { ...(cleanPayload || {}) };
    const cfg = typeof uc.getMeedcoConfig === 'function' ? (uc.getMeedcoConfig() || {}) : {};
    const pubId = p.publicAdminId || p.publicAdministrationId || cfg.publicAdministrationId || cfg.publicAdminId || null;
    if (pubId) {
        p.publicAdminId = pubId;
        p.publicAdministrationId = pubId;
    }
    const pubMeta = resolvePublicAdminMeta(pubId, p.rechargeCenterName);
    if (!p.publicAdministrationName && pubMeta.name) p.publicAdministrationName = pubMeta.name;
    if (!p.rechargeCenterName && cfg.rechargeCenterName) p.rechargeCenterName = cfg.rechargeCenterName;
    if (!p.dateLastPaid) p.dateLastPaid = new Date().toISOString().slice(0, 10);
    if (p.totalAmount !== undefined) p.totalAmount = Number(p.totalAmount) || 0;
    return p;
}

function syncSupplyItemToPortfolioStore(item, action = 'upsert') {
    try {
        if (!item) return;
        const portfolios = readPortfoliosStoreSafe();
        const itemId = String(item.id || '');
        const pno = String(item.portfolioNumber || '').trim();
        const linkedId = String(item._linkedPortfolioId || '');
        const idx = portfolios.findIndex(p =>
            (linkedId && String(p.id) === linkedId)
            || (itemId && String(p.id) === itemId)
            || (pno && pno !== '-' && String(p.portfolioNumber || '').trim() === pno)
        );
        if (action === 'delete') {
            if (idx >= 0 && portfolios[idx]?._createdFromSupplyStorage) {
                portfolios.splice(idx, 1);
                writePortfoliosStoreSafe(portfolios);
            }
            return;
        }
        const amt = Number(item.totalAmount || 0);
        if (idx >= 0) {
            portfolios[idx].userName = item.userName || portfolios[idx].userName;
            portfolios[idx].branch = item.rechargeCenterName || portfolios[idx].branch;
            portfolios[idx].totalCash = amt;
            portfolios[idx].date = String(item.dateLastPaid || portfolios[idx].date || '').slice(0, 10);
            if (item.notes) portfolios[idx].notes = item.notes;
            portfolios[idx]._pendingSync = Boolean(item._pendingSync);
            writePortfoliosStoreSafe(portfolios);
        } else if (pno) {
            portfolios.unshift({
                id: linkedId || item.id || ('SP-' + Date.now()),
                portfolioNumber: pno,
                date: String(item.dateLastPaid || new Date().toISOString().slice(0, 10)).slice(0, 10),
                time: new Date().toTimeString().slice(0, 5),
                userName: item.userName || '-',
                branch: item.rechargeCenterName || '-',
                shift: 'توريد خزينة مركزية',
                denominations: { d200: 0, d100: 0, d50: 0, d20: 0, d10: 0, d5: 0, coins: amt },
                totalCash: amt,
                totalBillsCount: 0,
                tafqeetText: '',
                systems: { unified: amt, iskra: 0, maasara: 0, other: 0 },
                totalSystems: amt,
                difference: 0,
                status: 'matched',
                notes: item.notes || 'مسجل من شاشة توريدات الخزينة المركزية',
                createdAt: new Date().toISOString(),
                _createdFromSupplyStorage: true,
                _pendingSync: Boolean(item._pendingSync)
            });
            writePortfoliosStoreSafe(portfolios);
        }
    } catch (_) {}
}

async function syncPortfolioIntoSupplyStorage(portfolio, action = 'upsert') {
    try {
        const store = readStore();
        if (!store.modules) store.modules = {};
        const list = Array.isArray(store.modules['supply-storage']) ? store.modules['supply-storage'] : [];

        if (action === 'delete') {
            const targetKey = String(portfolio?.id || portfolio?.portfolioNumber || portfolio || '').trim();
            store.modules['supply-storage'] = list.filter(r =>
                String(r.id) !== targetKey
                && String(r._linkedPortfolioId || '') !== targetKey
                && String(r.portfolioNumber || '') !== targetKey
            );
            writeStore(store);
            return { success: true };
        }

        const mapped = buildSupplyRowFromPortfolio(portfolio);
        if (!mapped) return { success: false };

        // Try live MEEDCO push quietly if active session permits it; fallback smoothly to pending sync
        let syncedLive = false;
        try {
            const normalized = normalizeSupplyStoragePayload({
                publicAdminId: mapped.publicAdminId,
                rechargeCenterName: mapped.rechargeCenterName,
                userName: mapped.userName,
                totalAmount: mapped.totalAmount,
                dateLastPaid: mapped.dateLastPaid,
                portfolioNumber: mapped.portfolioNumber,
                notes: mapped.notes
            });
            const meedcoRes = await uc.apiMeedcoRequest('/SupplyStorage/Add', 'POST', normalized, false, 5000).catch(() => null);
            if (isOkStatus(meedcoRes)) {
                syncedLive = true;
                if (meedcoRes.data?.id) mapped.id = meedcoRes.data.id;
                mapped._pendingSync = false;
                mapped.sourceLabel = 'متزامن: حافظة ⇄ المنظومة المركزية ✓';
            }
        } catch (_) {}

        if (!syncedLive) {
            mapped._pendingSync = true;
            mapped._pendingAction = 'create';
            mapped.sourceLabel = 'حافظة توريد ⇄ الخزينة (بانتظار المزامنة)';
        }

        const idx = list.findIndex(r =>
            String(r.id) === String(mapped.id)
            || (mapped._linkedPortfolioId && String(r._linkedPortfolioId || '') === String(mapped._linkedPortfolioId))
            || (mapped.portfolioNumber && String(r.portfolioNumber || '') === String(mapped.portfolioNumber))
        );
        if (idx >= 0) list[idx] = { ...list[idx], ...mapped };
        else list.unshift(mapped);
        store.modules['supply-storage'] = list;
        writeStore(store);
        return { success: true, syncedLive, data: mapped };
    } catch (e) {
        return { success: false, message: e.message };
    }
}

async function syncAllCentralTreasurySupplies(opts = {}) {
    try {
        const portfolios = readPortfoliosStoreSafe();
        for (const p of portfolios) {
            const store = readStore();
            const list = Array.isArray(store.modules?.['supply-storage']) ? store.modules['supply-storage'] : [];
            const exists = list.some(r =>
                String(r._linkedPortfolioId || '') === String(p.id || '')
                || (p.portfolioNumber && String(r.portfolioNumber || '') === String(p.portfolioNumber))
            );
            if (!exists) {
                const row = buildSupplyRowFromPortfolio(p);
                if (row) {
                    row._pendingSync = true;
                    row._pendingAction = 'create';
                    list.unshift(row);
                    if (!store.modules) store.modules = {};
                    store.modules['supply-storage'] = list;
                    writeStore(store);
                }
            }
        }

        const syncRes = await syncPendingToMeedco({ onlyModule: 'supply-storage' });
        const fresh = await getModuleData('supply-storage');
        const rows = Array.isArray(fresh?.data) ? fresh.data : [];
        const totalAmount = rows.reduce((s, r) => s + (Number(r.totalAmount) || 0), 0);
        return {
            success: true,
            mode: fresh?.mode || 'hydrated_ref',
            synced: syncRes?.synced || 0,
            failed: syncRes?.failed || 0,
            pendingCount: rows.filter(r => r && r._pendingSync).length,
            totalAmount: Math.round(totalAmount * 100) / 100,
            count: rows.length,
            data: rows,
            message: syncRes?.synced > 0
                ? `تم ربط ومزامنة ${syncRes.synced} توريد مع الخزينة المركزية بنجاح`
                : `تم ربط وتوحيد ${rows.length} سجل توريد (إجمالي ${totalAmount.toLocaleString('en-US', { minimumFractionDigits: 2 })} ج.م) في الخزينة المركزية بنجاح`
        };
    } catch (e) {
        return { success: false, message: e.message };
    }
}

const MODULE_CACHE_TTL_MS = 15 * 60 * 1000;
const AUTH_401_COOLDOWN_MS = 5 * 60 * 1000;

async function getModuleData(moduleKey, opts = {}) {
    const def = MODULES[moduleKey];
    if (!def) return { success: false, message: 'القسم غير معرف: ' + moduleKey };

    const force = Boolean(opts && opts.force);
    const hasCustomRange = Boolean(moduleKey === 'supply-storage' && (opts.from || opts.to));
    const store = readStore();
    const localRows = Array.isArray(store.modules[moduleKey]) ? store.modules[moduleKey] : [];
    const meta = store.meta?.[moduleKey] || {};

    // 0. Fast TTL cache hit for normal navigation (avoids session-check & slow network waterfall on every click)
    const freshStamp = Math.max(
        meta.lastLiveAt ? Date.parse(meta.lastLiveAt) || 0 : 0,
        meta.lastHydratedAt ? Date.parse(meta.lastHydratedAt) || 0 : 0
    );
    const hasActualSupplyRows = moduleKey !== 'supply-storage' || localRows.some(r => r && (r._liveMeedcoDerived || Number(r.totalAmount) > 0));
    const cacheHasRows = (localRows.length > 0 && hasActualSupplyRows) || (def.singleton && meta.mode === 'live');
    if (!force && !hasCustomRange && cacheHasRows && freshStamp > 0 && (Date.now() - freshStamp < MODULE_CACHE_TTL_MS)) {
        let cachedRows = localRows;
        if (moduleKey === 'supply-storage') {
            const portfolios = readPortfoliosStoreSafe().map((p, i) => buildSupplyRowFromPortfolio(p, i)).filter(Boolean);
            cachedRows = mergeSupplyStorageRows([], localRows, portfolios);
        }
        const pendingCount = cachedRows.filter(r => r && r._pendingSync).length;
        const baseMode = meta.mode === 'live' ? (pendingCount > 0 ? 'live_with_pending' : 'live') : 'hydrated_ref';
        return {
            success: true,
            cached: true,
            mode: baseMode,
            moduleKey,
            title: def.title,
            singleton: Boolean(def.singleton),
            readOnly: Boolean(def.readOnly),
            columns: def.columns,
            fields: def.fields,
            data: cachedRows,
            rawObject: def.singleton ? (cachedRows[0] || {}) : null,
            pendingCount
        };
    }

    // 1. Try direct MEEDCO endpoint (with 5-min 401 cooldown across all modules to prevent repeated Chrome session delays)
    let meedcoRes = null;
    const last401At = Number(meta.last401At || 0);
    const skip401Retry = !force && last401At > 0 && (Date.now() - last401At < AUTH_401_COOLDOWN_MS);
    if (def.list && !skip401Retry) {
        try {
            await raceTimeout(uc.ensureValidSession(), 2000, null);
            const listBody = moduleKey === 'supply-storage'
                ? {
                    filter: {
                        userId: null,
                        rechargeCenterId: null,
                        DateLastPaidFrom: opts.from || null,
                        DateLastPaidTo: opts.to || null
                    },
                    paginator: { page: 1, pageSize: 100, total: 0, pageSizes: [] },
                    sorting: { column: 'dateLastPaid', direction: 'desc' },
                    searchTerm: ''
                }
                : def.list.body;
            meedcoRes = await raceTimeout(
                uc.apiMeedcoRequest(def.list.path, def.list.method, listBody, false, force ? 6000 : 2600),
                force ? 7000 : 2800,
                { status: 408, timedOut: true, message: 'MEEDCO timeout' }
            );
            if (isAuthBlocked(meedcoRes)) {
                if (!store.meta) store.meta = {};
                store.meta[moduleKey] = { ...(store.meta[moduleKey] || {}), last401At: Date.now() };
                writeStore(store);
            }
        } catch (e) {
            meedcoRes = { status: 500, message: e.message };
        }
    } else if (skip401Retry) {
        meedcoRes = { status: 401, roleUnauthorized: true };
    }

    if (isOkStatus(meedcoRes)) {
        let items = [];
        if (def.singleton) {
            items = meedcoRes.data ? [meedcoRes.data] : [];
        } else {
            items = extractList(meedcoRes);
        }
        // Normalize charge-settings / module-video / user-manual keys if plain strings
        if (moduleKey === 'module-video' && items.length > 0 && typeof items[0] === 'string') {
            items = items.map((s, i) => ({ id: i + 1, moduleName: s, videoUrl: '' }));
        }
        if (moduleKey === 'user-manual-config' && items.length > 0 && typeof items[0] === 'string') {
            items = items.map((s, i) => ({ id: i + 1, name: s, title: s, description: '' }));
        }

        // Preserve any local pendingSync items appended on top; merge portfolios for supply-storage
        const pendingOnly = localRows.filter(r => r && r._pendingSync);
        let merged = def.singleton ? items : [...pendingOnly, ...items];
        if (moduleKey === 'supply-storage') {
            const portfolios = readPortfoliosStoreSafe().map((p, i) => buildSupplyRowFromPortfolio(p, i)).filter(Boolean);
            merged = mergeSupplyStorageRows(items, localRows, portfolios);
        }
        store.modules[moduleKey] = merged;
        store.meta[moduleKey] = { lastLiveAt: new Date().toISOString(), mode: 'live' };
        writeStore(store);

        return {
            success: true,
            mode: pendingOnly.length > 0 ? 'live_with_pending' : 'live',
            moduleKey,
            title: def.title,
            singleton: Boolean(def.singleton),
            readOnly: Boolean(def.readOnly),
            columns: def.columns,
            fields: def.fields,
            data: merged,
            rawObject: def.singleton ? (meedcoRes.data || {}) : null,
            pendingCount: merged.filter(r => r && r._pendingSync).length
        };
    }

    // 2. Try permitted MEEDCO live lookup hydration (e.g. when branch account hits 401 on strict Admin GetAll)
    const hydrated = await hydrateFromPermittedMeedco(moduleKey, opts);
    if (Array.isArray(hydrated) && (hydrated.length > 0 || moduleKey === 'supply-storage' || moduleKey === 'meter-logs' || moduleKey === 'meter-prices')) {
        const pendingOnly = localRows.filter(r => r && r._pendingSync);
        const deletedIds = new Set((store.meta?.[moduleKey]?.deletedIds || []).map(String));
        const seenIds = new Set(pendingOnly.map(x => String(x.id)));
        const merged = moduleKey === 'supply-storage'
            ? hydrated
            : [...pendingOnly, ...hydrated.filter(h => !seenIds.has(String(h.id)) && !deletedIds.has(String(h.id)))];
        store.modules[moduleKey] = merged;
        store.meta[moduleKey] = { ...(store.meta[moduleKey] || {}), lastHydratedAt: new Date().toISOString(), mode: 'hydrated_ref' };
        writeStore(store);
        return {
            success: true,
            mode: 'hydrated_ref',
            meedcoStatus: meedcoRes?.status || 401,
            moduleKey,
            title: def.title,
            singleton: Boolean(def.singleton),
            readOnly: Boolean(def.readOnly),
            columns: def.columns,
            fields: def.fields,
            data: merged,
            pendingCount: merged.filter(r => r && r._pendingSync).length
        };
    }

    // 3. Fallback to persisted store
    return {
        success: true,
        mode: isAuthBlocked(meedcoRes) ? 'local_auth_401' : 'local_store',
        meedcoStatus: meedcoRes?.status || 0,
        meedcoMessage: meedcoRes?.message || '',
        moduleKey,
        title: def.title,
        singleton: Boolean(def.singleton),
        readOnly: Boolean(def.readOnly),
        columns: def.columns,
        fields: def.fields,
        data: localRows,
        pendingCount: localRows.filter(r => r && r._pendingSync).length
    };
}

async function createModuleItem(moduleKey, payload) {
    const def = MODULES[moduleKey];
    if (!def) return { success: false, message: 'القسم غير معرف: ' + moduleKey };
    if (!def.add && !def.singleton) return { success: false, message: 'هذا القسم للعرض فقط' };

    let cleanPayload = { ...(payload || {}) };
    delete cleanPayload._pendingSync;
    delete cleanPayload._localId;
    if (moduleKey === 'supply-storage') {
        cleanPayload = normalizeSupplyStoragePayload(cleanPayload);
    } else if (moduleKey === 'meter-prices') {
        await getAllLookups().catch(() => null);
        cleanPayload = enrichAdminPayloadLabels(moduleKey, cleanPayload);
    }

    let res = null;
    if (def.singleton && def.update) {
        res = await uc.apiMeedcoRequest(def.update.path, def.update.method || 'PUT', cleanPayload).catch(e => ({ status: 500, message: e.message }));
    } else if (def.add) {
        res = await uc.apiMeedcoRequest(def.add.path, def.add.method || 'POST', cleanPayload).catch(e => ({ status: 500, message: e.message }));
    }

    if (isOkStatus(res)) {
        const savedLive = { ...(res.data && typeof res.data === 'object' ? res.data : cleanPayload), ...cleanPayload, id: res.data?.id || cleanPayload.id, _pendingSync: false, sourceLabel: 'متزامن مع الخزنة المركزية ✓' };
        if (moduleKey === 'supply-storage') {
            const store = readStore();
            const list = Array.isArray(store.modules[moduleKey]) ? store.modules[moduleKey] : [];
            list.unshift(savedLive);
            store.modules[moduleKey] = list;
            writeStore(store);
            syncSupplyItemToPortfolioStore(savedLive, 'upsert');
        }
        return {
            success: true,
            mode: 'live',
            message: res.message || 'تم الحفظ بنجاح على خادم المنظومة الأساسي',
            data: savedLive
        };
    }

    // Local persistence when MEEDCO rejects due to branch user permissions (401/403) or offline endpoint
    const store = readStore();
    const list = Array.isArray(store.modules[moduleKey]) ? store.modules[moduleKey] : [];
    const newItem = {
        ...cleanPayload,
        id: cleanPayload.id || `LOC-${Date.now()}`,
        _pendingSync: true,
        _pendingAction: 'create',
        sourceLabel: moduleKey === 'supply-storage' ? 'خزينة مركزية محلية ⇄ حافظة' : undefined,
        _savedAt: new Date().toISOString()
    };
    if (def.singleton) {
        store.modules[moduleKey] = [newItem];
    } else {
        list.unshift(newItem);
        store.modules[moduleKey] = list;
    }
    writeStore(store);
    if (moduleKey === 'supply-storage') {
        syncSupplyItemToPortfolioStore(newItem, 'upsert');
    }

    return {
        success: true,
        mode: 'local_pending_sync',
        pendingSync: true,
        meedcoStatus: res?.status || 401,
        message: isAuthBlocked(res)
            ? 'تم الحفظ محلياً في تطبيقك (حساب المنظومة النشط غير أدمن — محفوظ لحين المزامنة)'
            : `تم الحفظ محلياً (${res?.message || 'غير متصل بالمسار'})`,
        data: newItem
    };
}

async function updateModuleItem(moduleKey, payload) {
    const def = MODULES[moduleKey];
    if (!def) return { success: false, message: 'القسم غير معرف: ' + moduleKey };
    if (!def.update) return { success: false, message: 'التعديل غير مدعوم لهذا القسم' };

    let cleanPayload = { ...(payload || {}) };
    const id = cleanPayload.id;
    delete cleanPayload._pendingSync;
    delete cleanPayload._pendingAction;
    if (moduleKey === 'supply-storage') {
        cleanPayload = normalizeSupplyStoragePayload(cleanPayload);
    } else if (moduleKey === 'meter-prices') {
        await getAllLookups().catch(() => null);
        cleanPayload = enrichAdminPayloadLabels(moduleKey, cleanPayload);
    }

    const endpoint = def.update.path.replace('{id}', encodeURIComponent(id || ''));
    const res = await uc.apiMeedcoRequest(endpoint, def.update.method || 'PUT', cleanPayload).catch(e => ({ status: 500, message: e.message }));

    if (isOkStatus(res)) {
        if (moduleKey === 'supply-storage') syncSupplyItemToPortfolioStore(cleanPayload, 'upsert');
        return {
            success: true,
            mode: 'live',
            message: res.message || 'تم التحديث بنجاح على خادم المنظومة',
            data: res.data || cleanPayload
        };
    }

    const store = readStore();
    const list = Array.isArray(store.modules[moduleKey]) ? store.modules[moduleKey] : [];
    const idx = list.findIndex(r => String(r.id) === String(id));
    const updated = {
        ...(idx >= 0 ? list[idx] : {}),
        ...cleanPayload,
        _pendingSync: true,
        _pendingAction: idx >= 0 && list[idx]._pendingAction === 'create' ? 'create' : 'update',
        _savedAt: new Date().toISOString()
    };
    if (idx >= 0) list[idx] = updated;
    else if (def.singleton) store.modules[moduleKey] = [updated];
    else list.unshift(updated);
    store.modules[moduleKey] = list;
    writeStore(store);
    if (moduleKey === 'supply-storage') syncSupplyItemToPortfolioStore(updated, 'upsert');

    return {
        success: true,
        mode: 'local_pending_sync',
        pendingSync: true,
        meedcoStatus: res?.status || 401,
        message: 'تم التعديل محلياً بنجاح (محفوظ للمزامنة عند توفر صلاحية الأدمن)',
        data: updated
    };
}

async function deleteModuleItem(moduleKey, id) {
    const def = MODULES[moduleKey];
    if (!def) return { success: false, message: 'القسم غير معرف: ' + moduleKey };
    if (!def.del) return { success: false, message: 'الحذف غير مدعوم لهذا القسم' };

    const store = readStore();
    const list = Array.isArray(store.modules[moduleKey]) ? store.modules[moduleKey] : [];
    const isLocalOnly = String(id).startsWith('LOC-') || String(id).startsWith('SP-') || String(id).startsWith('SS-');

    if (!isLocalOnly) {
        const endpoint = def.del.path.replace('{id}', encodeURIComponent(id));
        const res = await uc.apiMeedcoRequest(endpoint, def.del.method || 'DELETE').catch(e => ({ status: 500, message: e.message }));
        if (isOkStatus(res)) {
            const removed = list.find(r => String(r.id) === String(id));
            store.modules[moduleKey] = list.filter(r => String(r.id) !== String(id));
            writeStore(store);
            if (moduleKey === 'supply-storage' && removed) syncSupplyItemToPortfolioStore(removed, 'delete');
            return { success: true, mode: 'live', message: res.message || 'تم الحذف من المنظومة بنجاح' };
        }
        if (!isAuthBlocked(res)) {
            return { success: false, message: res?.message || 'تعذر الحذف من الخادم' };
        }
    }

    const removedLocal = list.find(r => String(r.id) === String(id));
    store.modules[moduleKey] = list.filter(r => String(r.id) !== String(id));
    if (!store.meta) store.meta = {};
    if (!store.meta[moduleKey]) store.meta[moduleKey] = {};
    const prevDel = Array.isArray(store.meta[moduleKey].deletedIds) ? store.meta[moduleKey].deletedIds : [];
    if (!prevDel.includes(String(id))) prevDel.push(String(id));
    store.meta[moduleKey].deletedIds = prevDel.slice(-200);
    writeStore(store);
    if (moduleKey === 'supply-storage' && removedLocal) syncSupplyItemToPortfolioStore(removedLocal, 'delete');
    return { success: true, mode: 'local_pending_sync', message: 'تم الحذف من السجل المحلي في تطبيقك' };
}

async function toggleModuleItem(moduleKey, id) {
    const def = MODULES[moduleKey];
    if (!def || !def.toggle) return { success: false, message: 'تغيير الحالة غير مدعوم لهذا القسم' };
    const endpoint = def.toggle.path.replace('{id}', encodeURIComponent(id));
    const res = await uc.apiMeedcoRequest(endpoint, def.toggle.method || 'PUT', {}).catch(e => ({ status: 500, message: e.message }));
    if (isOkStatus(res)) {
        return { success: true, mode: 'live', message: res.message || 'تم تحديث الحالة على المنظومة' };
    }
    const store = readStore();
    const list = Array.isArray(store.modules[moduleKey]) ? store.modules[moduleKey] : [];
    const item = list.find(r => String(r.id) === String(id));
    if (item) {
        item.isActive = !item.isActive;
        item._pendingSync = true;
        writeStore(store);
    }
    return { success: true, mode: 'local_pending_sync', message: 'تم تغيير الحالة محلياً' };
}

async function syncPendingToMeedco(opts = {}) {
    const store = readStore();
    let synced = 0;
    let failed = 0;
    const errors = [];

    for (const [moduleKey, rows] of Object.entries(store.modules || {})) {
        if (opts?.onlyModule && moduleKey !== opts.onlyModule) continue;
        const def = MODULES[moduleKey];
        if (!def || !Array.isArray(rows)) continue;
        for (const row of rows) {
            if (!row || !row._pendingSync) continue;
            let payload = { ...row };
            const action = payload._pendingAction || 'create';
            delete payload._pendingSync;
            delete payload._pendingAction;
            delete payload._savedAt;
            delete payload._linkedPortfolioId;
            delete payload.sourceLabel;
            if (String(payload.id).startsWith('LOC-') || String(payload.id).startsWith('SP-') || String(payload.id).startsWith('SS-')) {
                delete payload.id;
            }
            if (moduleKey === 'supply-storage') {
                payload = normalizeSupplyStoragePayload(payload);
            }

            const ep = action === 'update' && def.update
                ? { path: def.update.path.replace('{id}', encodeURIComponent(row.id || '')), method: def.update.method || 'PUT' }
                : def.add;
            if (!ep) continue;

            const res = await uc.apiMeedcoRequest(ep.path, ep.method || 'POST', payload).catch(e => ({ status: 500, message: e.message }));
            if (isOkStatus(res)) {
                row._pendingSync = false;
                if (moduleKey === 'supply-storage') row.sourceLabel = 'متزامن: الخزينة ⇄ المنظومة ✓';
                if (res.data?.id) row.id = res.data.id;
                synced++;
            } else {
                failed++;
                errors.push(`${def.title}: ${res?.message || res?.status}`);
            }
        }
    }
    writeStore(store);
    return {
        success: failed === 0 || synced > 0,
        synced,
        failed,
        message: synced > 0
            ? `تمت مزامنة ${synced} سجل بنجاح مع الخادم المركزي` + (failed ? ` (تعذر ${failed})` : '')
            : (failed > 0 ? `تعذرت المزامنة (${errors[0] || 'تحقق من صلاحية الأدمن على الخادم المركزي'})` : 'لا توجد تعديلات معلقة للمزامنة')
    };
}

let _lookupsCache = null;
let _lookupsAt = 0;
let _lookupsInFlight = null;
async function getAllLookups(force = false) {
    if (!force && _lookupsCache && (Date.now() - _lookupsAt < 900000)) {
        return _lookupsCache;
    }
    if (_lookupsInFlight) return _lookupsInFlight;
    _lookupsInFlight = (async () => {
    await uc.ensureValidSession().catch(() => {});
    const stNow = readStore();
    let cachedPubList = Array.isArray(stNow.modules?.['public-admins']) && stNow.modules['public-admins'].length ? stNow.modules['public-admins'] : [];
    let cachedSubList = Array.isArray(stNow.modules?.['sub-admins']) && stNow.modules['sub-admins'].length ? stNow.modules['sub-admins'] : [];
    try {
        const hPath = path.join(__dirname, 'meedco_hierarchy_cache.json');
        if (fs.existsSync(hPath)) {
            const hc = JSON.parse(fs.readFileSync(hPath, 'utf8')) || {};
            if (!cachedPubList.length && hc.pubAdminById) cachedPubList = Object.values(hc.pubAdminById);
            if (!cachedSubList.length && hc.subAdminById) cachedSubList = Object.values(hc.subAdminById);
        }
    } catch (_) {}

    const [sectorsR, mcR, fiR, techRolesR, abuseR, pdR, pubList, subList, rcR, meterTypesList] = await Promise.all([
        uc.getSectorsDropdownLive().catch(() => null),
        uc.getMeterCompaniesWithCodeLive().catch(() => null),
        uc.getCustomerFormInitLive().catch(() => null),
        uc.apiMeedcoRequest('/TechniciansRolesTypes/GetAllJobSelectDropDown', 'GET').catch(() => null),
        uc.apiMeedcoRequest('/CustomizeAbuses/GetAbuseTypesDropDown', 'GET').catch(() => null),
        uc.apiMeedcoRequest('/placeDescription/GetByCustomerTypeIds', 'POST', [46, 47]).catch(() => null),
        cachedPubList.length ? Promise.resolve(cachedPubList) : hydrateFromPermittedMeedco('public-admins').catch(() => []),
        cachedSubList.length ? Promise.resolve(cachedSubList) : hydrateFromPermittedMeedco('sub-admins').catch(() => []),
        (typeof uc.getUnifiedReportDropdownLive === 'function' ? Promise.race([uc.getUnifiedReportDropdownLive('rechargeCentersByAdmin', {}).catch(() => null), new Promise(r => setTimeout(() => r(null), 4000))]) : Promise.resolve(null)),
        hydrateFromPermittedMeedco('meter-types').catch(() => [])
    ]);

    const mtMap = new Map();
    (Array.isArray(meterTypesList) ? meterTypesList : []).forEach(mt => {
        if (mt?.id && !mtMap.has(String(mt.id))) {
            mtMap.set(String(mt.id), { id: mt.id, name: mt.name, meterCompanyId: mt.meterCompanyId, meterCompanyName: mt.meterCompanyName });
        }
    });
    const subTypeOpts = (fiR?.data?.subscribtionTypes || [
        { id: 49, name: 'مشترك جديد' },
        { id: 50, name: 'كودي عميل منصة' },
        { id: 73, name: 'احلال' },
        { id: 163, name: 'احلال كودي' }
    ]).map(s => ({ id: s.id, name: `${String(s.name || '').trim()} (${s.id})` }));

    const collectorSet = new Map();
    const addColName = (raw) => {
        const nm = String(raw || '').replace(/\s+/g, ' ').trim();
        if (nm && nm !== '-' && !collectorSet.has(nm)) collectorSet.set(nm, { id: nm, name: nm });
    };
    try {
        const usersCacheFile = path.join(__dirname, 'meedco_users_cache.json');
        if (fs.existsSync(usersCacheFile)) {
            const arr = JSON.parse(fs.readFileSync(usersCacheFile, 'utf8'));
            if (Array.isArray(arr)) arr.forEach(u => addColName(u?.name || u?.fullName || u?.userName));
        }
    } catch (_) {}
    readPortfoliosStoreSafe().forEach(p => addColName(p?.userName));

    const centerSet = new Map();
    const addCenterName = (raw) => {
        const nm = String(raw || '').replace(/\s+/g, ' ').trim();
        if (nm && nm !== '-' && !centerSet.has(nm)) centerSet.set(nm, { id: nm, name: nm });
    };
    const cfg = typeof uc.getMeedcoConfig === 'function' ? (uc.getMeedcoConfig() || {}) : {};
    if (cfg.rechargeCenterName) addCenterName(cfg.rechargeCenterName);
    (rcR?.data || []).forEach(c => addCenterName(c?.name || c?.title));
    (Array.isArray(subList) ? subList : []).forEach(sb => {
        const sName = String(sb?.name || '').replace(/^\d+\s*-->\s*/, '').trim();
        if (sName) addCenterName(sName.includes('مركز') || sName.includes('هندسة') ? sName : `هندسة ${sName}`);
    });
    readPortfoliosStoreSafe().forEach(p => addCenterName(p?.branch));

    const out = {
        sectors: sectorsR?.data || [],
        publicAdmins: Array.isArray(pubList) ? pubList : [],
        subAdmins: Array.isArray(subList) ? subList : [],
        rechargeCenters: Array.from(centerSet.values()),
        collectors: Array.from(collectorSet.values()),
        regions: [],
        commercialSectors: fiR?.data?.commercialSectors || [],
        meterCompanies: mcR?.companies || [],
        meterTypes: Array.from(mtMap.values()),
        subscriptionTypes: subTypeOpts,
        activities: fiR?.data?.activities || [],
        placeDescriptions: extractList(pdR),
        placeDescriptionTypes: [],
        technicianRoles: extractList(techRolesR),
        abuseTypes: extractList(abuseR)
    };
    _lookupsCache = out;
    _lookupsAt = Date.now();
    return out;
    })();
    try {
        return await _lookupsInFlight;
    } finally {
        _lookupsInFlight = null;
    }
}

/**
 * Bulk Importers (all 18 MEEDCO Bulk Actions)
 */
const BULK_TARGETS = {
    customer: { title: 'استيراد بيانات المشتركين', path: '/Customer/ImportCustomerData/', sampleCols: ['code', 'name', 'nationalId', 'meterNumber', 'address'] },
    daily: { title: 'استيراد / تحديث اليوميات', path: '/Daily/Import', sampleCols: ['name', 'code', 'regionId', 'isActive'] },
    meterPrice: { title: 'استيراد / تحديث أسعار العدادات', path: '/MeterPrice/ImportSingleTriple', sampleCols: ['activityId', 'meterCompanyId', 'meterTypeId', 'price', 'initialChargeValue'] },
    debts: { title: 'استيراد الديون', path: '/Debt/Import', sampleCols: ['customerCode', 'debtTypeId', 'amount', 'installmentsCount', 'notes'] },
    credits: { title: 'استيراد الدفعات', path: '/Credit/Import', sampleCols: ['customerCode', 'amount', 'notes'] },
    'customer-subscription-type': { title: 'تحديث نوع اشتراك المشتركين', path: '/Customer/UpdateCustomerSubscriptionTypes', sampleCols: ['customerCode', 'subscriptionTypeId'] },
    'commercial-sectors': { title: 'استيراد قطاعات تجارية جدد', path: '/CommercialSector/ImportCommercialSector/', sampleCols: ['name', 'code', 'paymentTypeId'] },
    'purposes-of-use': { title: 'استيراد أغراض استخدام جدد', path: '/PurposesOfUse/ImportPurposesUse/', sampleCols: ['name', 'code', 'commercialSectorId'] },
    cleaningFeeException: { title: 'استيراد استثناءات رسوم النظافة', path: '/CleaningFeeException/Import', sampleCols: ['customerCode', 'minFee', 'maxFee', 'reason'] },
    placeDescription: { title: 'استيراد وصف المكان', path: '/PlaceDescription/ImportPlaceDescription/', sampleCols: ['name', 'placeDescriptionTypeId', 'activityId', 'cleaningFee'] },
    placeDescriptionType: { title: 'استيراد اسم وصف المكان', path: '/PlaceDescriptionType/Import', sampleCols: ['name', 'customerTypeId'] },
    'contract-date': { title: 'استيراد تواريخ التعاقد للمشتركين', path: '/Customer/UpdateContractDateBulk', sampleCols: ['customerCode', 'contractDate'] },
    'update-customer-placedesc': { title: 'تحديث نشاط / وصف مكان المشتركين', path: '/Customer/UpdateCustomerActivityPlaceDescBulk', sampleCols: ['customerCode', 'activityId', 'placeDescriptionId'] },
    transformers: { title: 'استيراد المحولات', path: '/Transformer/BulkImportTransformers', sampleCols: ['name', 'code', 'capacity', 'regionId'] },
    'unit-state': { title: 'تحديث بيانات حالة الوحدات السكنية', path: '/Customer/BulkUpdateCustomersUnitStates', sampleCols: ['customerCode', 'unitStateId', 'verificationTypeId'] },
    technicians: { title: 'استيراد وتعديل الفنيين', path: '/Technicians/ImportTechnician/', sampleCols: ['TechnicianName', 'NationalId', 'PhoneNumber', 'RoleId', 'SubAdministrationId'] },
    examiners: { title: 'استيراد الكشافين', path: '/Examiners/ImportExaminers', sampleCols: ['Name', 'NationalId', 'PhoneNumber', 'SubAdministrationId'] },
    holidays: { title: 'استيراد الإجازات والعطلات', path: '/Holidays/import', sampleCols: ['holidayName', 'holidayDate'] },
    reconciliation: { title: 'تسوية الشحنات الخارجية', path: '/Customer/ImportReconciliation/', sampleCols: ['customerCode', 'amount', 'transactionDate', 'receiptNumber'] }
};

async function handleBulkImport(targetKey, rows, extra = {}) {
    const cfg = BULK_TARGETS[targetKey];
    if (!cfg) return { success: false, message: 'هدف الاستيراد غير معرف: ' + targetKey };
    if (!Array.isArray(rows) || rows.length === 0) {
        return { success: false, message: 'الملف المرفوع فارغ أو لا يحتوي على صفوف صالحة' };
    }

    const bodyToSend = targetKey === 'reconciliation'
        ? { typeId: Number(extra.typeId || 1), fromDate: extra.fromDate || new Date().toISOString().slice(0, 10), toDate: extra.toDate || new Date().toISOString().slice(0, 10), Data: rows }
        : rows;
    const res = await uc.apiMeedcoRequest(cfg.path, 'POST', bodyToSend).catch(e => ({ status: 500, message: e.message }));
    if (isOkStatus(res)) {
        return {
            success: true,
            mode: 'live',
            count: rows.length,
            message: res.message || `تم استيراد ${rows.length} سجل بنجاح إلى المنظومة (${cfg.title})`,
            data: res.data
        };
    }

    // Store record locally so user never loses imported batch
    const store = readStore();
    store.bulkBatches = store.bulkBatches || [];
    store.bulkBatches.unshift({
        id: 'BULK-' + Date.now(),
        targetKey,
        title: cfg.title,
        rowsCount: rows.length,
        rows: rows.slice(0, 200),
        meedcoStatus: res?.status || 401,
        createdAt: new Date().toISOString()
    });
    if (store.bulkBatches.length > 30) store.bulkBatches.length = 30;
    writeStore(store);

    return {
        success: true,
        mode: 'local_pending_sync',
        count: rows.length,
        meedcoStatus: res?.status || 401,
        message: isAuthBlocked(res)
            ? `تم تجهيز وحفظ دفعة الاستيراد (${rows.length} صف) محلياً — تنفيذها المباشر على الخادم يتطلب صلاحية أدمن (${res.status})`
            : `تم حفظ الدفعة محلياً (${rows.length} صف) — رد الخادم: ${res?.message || res?.status}`,
        data: { errorData: res?.data?.errorData || [], validData: res?.data?.validData || rows }
    };
}

/**
 * Real Card Tools: Update Card (/updatecard), Upgrade G1 (/upgradecardtog1), Meter Read (/meterread)
 */
async function handleCardDetectAndInfo() {
    let detect = null;
    if (typeof uc.detectCardOnlyLive === 'function') {
        detect = await uc.detectCardOnlyLive().catch(() => null);
    }
    if (!detect || !detect.success) {
        return detect || { success: false, message: 'خدمة قارئ الكروت غير متاحة أو لم يتم وضع الكارت' };
    }
    const readRes = await uc.readCustomerCardLive({ mode: 'search', isCustomerInquiry: true }).catch(() => null);
    const cardData = readRes?.data || {};
    const cust = readRes?.customer || {};
    return {
        success: true,
        detect,
        cardType: detect.cardType || 'client',
        generationType: detect.generationType || cardData.generationType || 'g1',
        vendorId: detect.vendorId || cardData.vendorId || 0,
        vendorName: detect.vendorName || cardData.vendorName || '',
        isNeedUpdate: Boolean(readRes?.isNeedUpdate || cardData.isNeedUpdate),
        isNeedUpgrade: Boolean(readRes?.isNeedUpgrade || cardData.isNeedUpgrade),
        hasCharge: Boolean(readRes?.hasCharge),
        customerName: cust.name || cardData.customerName || '',
        customerCode: cust.code || cardData.code || cardData.customerCode || '',
        meterNumber: cust.meterNumber || cardData.meterNumber || '',
        customerId: readRes?.customerId || cardData.id || cust.id || null
    };
}

async function handleUpdateOrUpgradeCard(options = {}) {
    const isG1Mode = options.mode === 'upgrade_g1';
    const mode = isG1Mode ? 'g1' : (options.generationType || 'generic');
    const meterCompanyId = Number(options.meterCompanyId || 0) || null;
    try {
        const detected = await uc.detectCardOnlyLive();
        if (!detected || !detected.success) {
            return { success: false, message: detected?.message || 'لم يتم اكتشاف كارت في القارئ. تأكد من وضع الكارت وتثبيته.' };
        }
        const readRes = await uc.readCustomerCardLive({ mode: 'search', isCustomerInquiry: true }).catch(() => null);
        const cardData = readRes?.data || {};
        const cust = readRes?.customer || {};
        const resolvedVendor = meterCompanyId || detected.vendorId || detected.vendor_id || cardData.vendorId || 3;
        const resolvedGen = isG1Mode ? 'g1' : (options.generationType || detected.generationType || cardData.generationType || 'g1');
        const payload = {
            id: readRes?.customerId || cardData.id || cust.id || undefined,
            uuid: cardData.uuid || cardData.operation_uuid || detected.uuid || '',
            cardType: options.cardType || detected.cardType || detected.card_type || 'client',
            vendorCode: resolvedVendor,
            choosedVendorCode: resolvedVendor,
            generationType: resolvedGen,
            isNotActiveCard: Boolean(options.isNotActiveCard),
            meterNumber: cardData.meterNumber || cust.meterNumber || '',
            customerCode: cardData.code || cardData.customerCode || cust.code || ''
        };

        const meedcoRes = await uc.apiMeedcoRequest('/CustomerMeterTransaction/updateCard', 'POST', payload).catch(e => ({ status: 500, message: e.message }));
        if (isOkStatus(meedcoRes)) {
            return {
                success: true,
                mode: 'live',
                message: isG1Mode ? 'تمت ترقية الكارت إلى الجيل الأول (G1) بنجاح' : 'تم تحديث الكارت بنجاح',
                data: { ...payload, detected, server: meedcoRes.data }
            };
        }
        return {
            success: false,
            meedcoStatus: meedcoRes?.status,
            message: meedcoRes?.message || (isG1Mode ? 'تعذرت ترقية الكارت إلى G1' : 'تعذر تحديث الكارت'),
            data: { ...payload, detected }
        };
    } catch (err) {
        return { success: false, message: err.message || 'خطأ أثناء التعامل مع الكارت' };
    }
}

async function handleMeterReadQuery(queryParams = {}) {
    try {
        let custId = String(queryParams.customerId || '').trim();
        let search = String(queryParams.query || queryParams.meterNumber || '').trim();
        let customerInfo = null;

        if (!custId && !search) {
            // Read directly from inserted smart card
            const cardRead = await uc.readCustomerCardLive({ mode: 'search', isCustomerInquiry: true }).catch(() => null);
            if (cardRead && cardRead.success) {
                const cd = cardRead.data || {};
                const cu = cardRead.customer || {};
                custId = String(cardRead.customerId || cd.customerId || cd.id || cu.id || '').trim();
                search = String(cd.meterNumber || cu.meterNumber || cd.code || cu.code || cd.customerCode || '').trim();
                customerInfo = {
                    id: custId,
                    name: cu.name || cd.customerName || '',
                    code: cu.code || cd.code || cd.customerCode || '',
                    meterNumber: cu.meterNumber || cd.meterNumber || '',
                    meterCompanyName: cu.meterCompanyName || cardRead.vendorName || '',
                    sectorName: cu.sectorName || '',
                    publicAdminName: cu.publicAdminName || ''
                };
            }
        }

        if (!custId && search) {
            const sr = await uc.searchCustomerLive(search).catch(() => null);
            const list = Array.isArray(sr?.data?.result) ? sr.data.result : (Array.isArray(sr?.data) ? sr.data : (sr?.data ? [sr.data] : []));
            const first = list[0] || null;
            if (first) {
                custId = String(first.id || first.customerId || '').trim();
                customerInfo = first;
            }
        }

        if (!custId) {
            return { success: false, message: 'يرجى وضع كارت المشترك في القارئ أو إدخال كود المشترك / رقم العداد' };
        }

        const readRes = await uc.apiMeedcoRequest('/CustomerMeterTransaction/GetCustomerMeterRead/' + encodeURIComponent(custId), 'GET').catch(e => ({ status: 500, message: e.message }));
        let reads = extractList(readRes);
        if (!reads.length && readRes?.data && typeof readRes.data === 'object' && !Array.isArray(readRes.data)) {
            if (Array.isArray(readRes.data.meterReads)) reads = readRes.data.meterReads;
            else if (Array.isArray(readRes.data.reads)) reads = readRes.data.reads;
            else if (Array.isArray(readRes.data.customerMeterReads)) reads = readRes.data.customerMeterReads;
            else if (Object.keys(readRes.data).length > 0) reads = [readRes.data];
        }
        return {
            success: isOkStatus(readRes) || reads.length > 0,
            message: readRes?.message || (reads.length ? 'تم جلب قراءات العداد بنجاح' : 'لا توجد قراءات مسجلة لهذا العداد'),
            customer: customerInfo,
            reads,
            raw: readRes?.data || null
        };
    } catch (err) {
        return { success: false, message: err.message };
    }
}

module.exports = {
    MODULES,
    BULK_TARGETS,
    getModuleData,
    createModuleItem,
    updateModuleItem,
    deleteModuleItem,
    toggleModuleItem,
    syncPendingToMeedco,
    syncPortfolioIntoSupplyStorage,
    syncAllCentralTreasurySupplies,
    querySupplyRequiredAmountLive,
    queryLiveMeterInitialCharge,
    queryLiveMeterLogs,
    getAllLookups,
    handleBulkImport,
    handleCardDetectAndInfo,
    handleUpdateOrUpgradeCard,
    handleMeterReadQuery
};
