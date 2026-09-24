require("dotenv").config();

const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const XLSX = require("xlsx");

const { WhatsAppService, TEXT_LIMIT, CAPTION_LIMIT } = require("./wa_service");
const { RateLimiter } = require("./rate_limiter");

const app = express();

const PORT = Number(process.env.PORT || 3000);
const ADMIN_TOKEN = process.env.ADMIN_TOKEN;

if (!ADMIN_TOKEN) {
    console.error("مقدار ADMIN_TOKEN را در فایل .env تنظیم کن.");
    process.exit(1);
}

// حداقل تأخیر مجاز بین ارسال‌ها (میلی‌ثانیه) — برای کاهش ریسک محدود شدن حساب واتساپ.
const MIN_DELAY_MS = Number(process.env.MIN_DELAY_MS || 6000);

/* -------------------------------------------------------------------------- */
/* Persistent storage (روی دیسک سرور — نه روی مرورگر)                        */
/* -------------------------------------------------------------------------- */
//
// همه‌چیز (لیست شماره‌ها، متن پیام، عکس، محل ارسال، نتایج) در یک فایل JSON
// روی خود سرور نگه‌داری می‌شود. نشست ورود واتساپ هم در «data/wa_auth» ذخیره می‌شود.
// به همین دلیل، با باز کردن پنل از هر دستگاهی (گوشی، سیستم دیگر، یا همان سیستم
// بعد از ری‌استارت) همه‌چیز از قبل آماده است و نیازی به اسکن دوبارهٔ QR یا
// آپلود دوبارهٔ اکسل/متن/عکس نیست (مگر اینکه از گوشی، دستگاه را Unlink کرده باشی).

const DATA_DIR = path.join(__dirname, "data");
const STATE_FILE = path.join(DATA_DIR, "state.json");
const RATE_LIMIT_FILE = path.join(DATA_DIR, "rate_limit_state.json");
const PERSISTENT_PHOTO_DIR = path.join(__dirname, "uploads", "persistent");

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(PERSISTENT_PHOTO_DIR)) fs.mkdirSync(PERSISTENT_PHOTO_DIR, { recursive: true });

function defaultState() {
    return {
        listId: null,
        numbers: [], // [{ phone, status }]
        text: "",
        photo: null, // { filename, originalName, mimeType, size }
        cursor: 0,
        results: [], // [{ phone, status, error, time }]
        batch: {
            status: "idle", // idle | running | stopped | done
            total: 0,
            startOffset: 0,
            processed: 0,
            delayMs: MIN_DELAY_MS,
            startedAt: null,
        },
    };
}

function loadState() {
    try {
        if (!fs.existsSync(STATE_FILE)) return defaultState();
        const raw = fs.readFileSync(STATE_FILE, "utf8");
        const parsed = JSON.parse(raw);
        return { ...defaultState(), ...parsed, batch: { ...defaultState().batch, ...(parsed.batch || {}) } };
    } catch (error) {
        console.error("خطا در خواندن state.json، از حالت پیش‌فرض استفاده می‌شود:", error.message);
        return defaultState();
    }
}

function saveState(state) {
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), "utf8");
}

let state = loadState();

// اگر سرور در حین یک عملیات گروهی ری‌استارت شده باشد، دیگر job در حافظه وجود ندارد؛
// وضعیت را روی "متوقف‌شده" علامت می‌زنیم تا در پنل به‌اشتباه "در حال اجراست" نشان داده نشود.
if (state.batch.status === "running") {
    state.batch.status = "stopped";
    saveState(state);
}

// فقط یک عملیات ارسال گروهی هم‌زمان مجاز است (چون یک اکانت واتساپ بیشتر نداریم).
let activeBatch = null; // { stopRequested: boolean } در حین اجرا

/* -------------------------------------------------------------------------- */
/* Rate limiter                                                               */
/* -------------------------------------------------------------------------- */

const rateLimiter = new RateLimiter(RATE_LIMIT_FILE, {
    maxMessagesPerMinute: Number(process.env.MAX_MESSAGES_PER_MINUTE || 8),
    maxMessagesPerHour: Number(process.env.MAX_MESSAGES_PER_HOUR || 30),
    maxNewContactsPerDay: Number(process.env.MAX_NEW_CONTACTS_PER_DAY || 200),
});

/* -------------------------------------------------------------------------- */
/* WhatsApp service                                                           */
/* -------------------------------------------------------------------------- */

const wa = new WhatsAppService();
wa.start().catch((error) => console.error("خطا در راه‌اندازی اتصال واتساپ:", error.message));

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/* -------------------------------------------------------------------------- */
/* Multer (فقط برای دریافت فایل‌های آپلودی؛ ذخیرهٔ نهایی توسط خودمان انجام می‌شود) */
/* -------------------------------------------------------------------------- */

const photoUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const allowed = ["image/jpeg", "image/png", "image/webp", "image/gif"];
        if (!allowed.includes(file.mimetype)) {
            return cb(new Error("فقط فایل‌های تصویری (jpg, png, webp, gif) مجاز هستند."));
        }
        cb(null, true);
    },
});

const excelUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 20 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        if (ext !== ".xlsx" && ext !== ".xls" && ext !== ".csv") {
            return cb(new Error("فقط فایل Excel با فرمت XLSX، XLS یا CSV مجاز است."));
        }
        cb(null, true);
    },
});

/* -------------------------------------------------------------------------- */
/* Express setup                                                              */
/* -------------------------------------------------------------------------- */

app.use(express.json({ limit: "5mb" }));
app.use(express.static(path.join(__dirname, "public")));

/* -------------------------------------------------------------------------- */
/* Auth                                                                        */
/* -------------------------------------------------------------------------- */

function authMiddleware(req, res, next) {
    const auth = req.headers.authorization || "";
    if (!auth.startsWith("Bearer ")) {
        return res.status(401).json({ success: false, error: "دسترسی غیرمجاز." });
    }
    const token = auth.substring(7);
    if (token !== ADMIN_TOKEN) {
        return res.status(403).json({ success: false, error: "رمز پنل اشتباه است." });
    }
    next();
}

/* -------------------------------------------------------------------------- */
/* Phone normalization                                                        */
/* -------------------------------------------------------------------------- */

function normalizePhone(value) {
    if (value === undefined || value === null) return "";

    let phone = String(value).trim();
    phone = phone.replace(/\s|-|\(|\)/g, "");

    // اعداد فارسی به انگلیسی
    phone = phone.replace(/[۰-۹]/g, (d) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(d)));
    // اعداد عربی به انگلیسی
    phone = phone.replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)));

    if (phone.startsWith("00")) phone = "+" + phone.substring(2);
    if (!phone.startsWith("+")) {
        // اگر با کد کشور شروع نشده، فرض می‌کنیم نامعتبر است مگر با + شروع شود.
        return "";
    }

    if (!/^\+[1-9]\d{7,14}$/.test(phone)) return "";

    return phone;
}

function computeListId(phoneList) {
    const joined = phoneList.join(",");
    let hash = 0;
    for (let i = 0; i < joined.length; i++) {
        hash = (hash * 31 + joined.charCodeAt(i)) >>> 0;
    }
    return phoneList.length + ":" + hash;
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

function clearPersistentPhotoFiles() {
    const files = fs.readdirSync(PERSISTENT_PHOTO_DIR);
    for (const file of files) {
        try {
            fs.unlinkSync(path.join(PERSISTENT_PHOTO_DIR, file));
        } catch (_) {
            // ignore
        }
    }
}

function publicState() {
    const remaining = Math.max(0, state.numbers.length - state.cursor);
    return {
        listId: state.listId,
        numbers: state.numbers,
        text: state.text,
        photo: state.photo,
        cursor: state.cursor,
        remaining,
        totalNumbers: state.numbers.length,
        results: state.results,
        batch: state.batch,
        rateLimit: rateLimiter.status(),
        minDelayMs: MIN_DELAY_MS,
        whatsapp: wa.getStatus(),
    };
}

/* -------------------------------------------------------------------------- */
/* GET current state (برای بارگذاری خودکار پنل روی هر دستگاهی)               */
/* -------------------------------------------------------------------------- */

app.get("/api/state", authMiddleware, (req, res) => {
    return res.json({ success: true, state: publicState() });
});

/* -------------------------------------------------------------------------- */
/* اتصال واتساپ (QR / وضعیت / خروج)                                          */
/* -------------------------------------------------------------------------- */

app.get("/api/whatsapp/status", authMiddleware, (req, res) => {
    return res.json({ success: true, whatsapp: wa.getStatus() });
});

app.post("/api/whatsapp/logout", authMiddleware, async (req, res) => {
    try {
        if (activeBatch) {
            return res.status(409).json({ success: false, error: "ابتدا ارسال گروهی در حال اجرا را متوقف کن." });
        }
        await wa.logoutAndReset();
        return res.json({ success: true });
    } catch (error) {
        console.error(error);
        return res.status(500).json({ success: false, error: error.message });
    }
});

/* -------------------------------------------------------------------------- */
/* Excel import (ذخیرهٔ دائمی شماره‌ها روی سرور)                              */
/* -------------------------------------------------------------------------- */

app.post("/api/state/excel", authMiddleware, excelUpload.single("excel"), (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, error: "فایل Excel انتخاب نشده است." });
        }

        const workbook = XLSX.read(req.file.buffer, { type: "buffer" });
        const firstSheet = workbook.Sheets[workbook.SheetNames[0]];
        const rows = XLSX.utils.sheet_to_json(firstSheet, { header: 1, defval: "" });

        const numbers = [];
        const seen = new Set();

        for (const row of rows) {
            if (!row || row.length === 0) continue;
            const raw = row[0];
            const phone = normalizePhone(raw);
            if (!phone) continue;
            if (seen.has(phone)) continue;
            seen.add(phone);
            numbers.push(phone);
        }

        const newListId = computeListId(numbers);

        if (newListId === state.listId) {
            // همان فایلی است که قبلاً وارد شده؛ وضعیت/محل ارسال قبلی دست‌نخورده می‌ماند.
        } else {
            state.listId = newListId;
            state.numbers = numbers.map((phone) => ({ phone, status: "" }));
            state.cursor = 0;
            state.results = [];
            state.batch = defaultState().batch;
        }

        saveState(state);

        return res.json({ success: true, count: numbers.length, state: publicState() });
    } catch (error) {
        console.error(error);
        return res.status(500).json({ success: false, error: error.message });
    }
});

/* -------------------------------------------------------------------------- */
/* ذخیرهٔ دائمی متن پیام                                                      */
/* -------------------------------------------------------------------------- */

app.post("/api/state/text", authMiddleware, (req, res) => {
    state.text = String(req.body.text || "");
    saveState(state);
    return res.json({ success: true });
});

/* -------------------------------------------------------------------------- */
/* ذخیرهٔ دائمی عکس                                                           */
/* -------------------------------------------------------------------------- */

app.post("/api/state/photo", authMiddleware, photoUpload.single("photo"), (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, error: "عکسی انتخاب نشده است." });
        }

        clearPersistentPhotoFiles();

        const ext = path.extname(req.file.originalname) || "";
        const filename = `photo-${Date.now()}${ext}`;
        fs.writeFileSync(path.join(PERSISTENT_PHOTO_DIR, filename), req.file.buffer);

        state.photo = {
            filename,
            originalName: req.file.originalname,
            mimeType: req.file.mimetype,
            size: req.file.size,
        };
        saveState(state);

        return res.json({ success: true, photo: state.photo });
    } catch (error) {
        console.error(error);
        return res.status(500).json({ success: false, error: error.message });
    }
});

app.delete("/api/state/photo", authMiddleware, (req, res) => {
    clearPersistentPhotoFiles();
    state.photo = null;
    saveState(state);
    return res.json({ success: true });
});

// نمایش عکس ذخیره‌شده (برای پیش‌نمایش در پنل)
app.get("/media/photo", authMiddleware, (req, res) => {
    if (!state.photo) return res.status(404).send("عکسی ذخیره نشده است.");
    const filePath = path.join(PERSISTENT_PHOTO_DIR, state.photo.filename);
    if (!fs.existsSync(filePath)) return res.status(404).send("فایل عکس یافت نشد.");
    res.setHeader("Content-Type", state.photo.mimeType || "image/jpeg");
    return fs.createReadStream(filePath).pipe(res);
});

/* -------------------------------------------------------------------------- */
/* بازنشانی محل ارسال / پاک کردن گزارش                                       */
/* -------------------------------------------------------------------------- */

app.post("/api/state/reset-cursor", authMiddleware, (req, res) => {
    state.cursor = 0;
    saveState(state);
    return res.json({ success: true });
});

app.post("/api/state/clear-report", authMiddleware, (req, res) => {
    state.results = [];
    state.numbers.forEach((item) => (item.status = ""));
    saveState(state);
    return res.json({ success: true });
});

/* -------------------------------------------------------------------------- */
/* Send one message (manual single send) — از متن/عکس ذخیره‌شده استفاده می‌کند */
/* -------------------------------------------------------------------------- */

function recordResult(result) {
    state.results.push(result);
    const num = state.numbers.find((n) => n.phone === result.phone);
    if (num) num.status = result.status;
    saveState(state);
}

app.post("/api/send", authMiddleware, async (req, res) => {
    const phone = normalizePhone(req.body.phone);

    if (!phone) {
        return res.status(400).json({ success: false, status: "failed", error: "شماره تلفن معتبر نیست." });
    }

    if (!wa.isConnected()) {
        return res.status(409).json({ success: false, status: "failed", phone, error: "اتصال به واتساپ برقرار نیست. ابتدا از بخش اتصال، QR را اسکن کن." });
    }

    const photoPath = state.photo ? path.join(PERSISTENT_PHOTO_DIR, state.photo.filename) : null;

    if (!state.text && !photoPath) {
        return res.status(400).json({ success: false, status: "failed", phone, error: "متن یا عکس ذخیره‌شده‌ای وجود ندارد." });
    }

    try {
        if (!rateLimiter.canContactNewNumber(phone)) {
            const result = {
                phone,
                status: "failed",
                error: "سقف روزانهٔ شماره‌های جدید پر شده؛ فردا دوباره تلاش کن.",
                time: new Date().toISOString(),
            };
            recordResult(result);
            return res.status(429).json({ success: false, ...result });
        }

        const jid = await wa.resolveJid(phone);
        if (!jid) {
            const result = {
                phone,
                status: "not_found",
                error: "این شماره روی واتساپ فعال نیست.",
                time: new Date().toISOString(),
            };
            recordResult(result);
            return res.status(404).json({ success: false, ...result });
        }

        rateLimiter.recordNewContact(phone);

        const waitMs = rateLimiter.waitMsForMessageSlot();
        if (waitMs > 0) await sleep(waitMs);

        await wa.sendSmart(jid, state.text, photoPath);
        rateLimiter.recordMessageSent();

        const result = { phone, status: "sent", error: "", time: new Date().toISOString() };
        recordResult(result);

        return res.json({ success: true, status: "sent", phone, message: "ارسال با موفقیت انجام شد." });
    } catch (error) {
        console.error("SEND ERROR:", error);
        const result = { phone, status: "failed", error: error.message || "خطای ناشناخته", time: new Date().toISOString() };
        recordResult(result);
        return res.status(500).json({ success: false, ...result });
    }
});

/* -------------------------------------------------------------------------- */
/* Batch sending job (count + delay, stoppable, ادامه‌دار روی سرور)          */
/* -------------------------------------------------------------------------- */

app.post("/api/batch/start", authMiddleware, (req, res) => {
    try {
        if (activeBatch) {
            return res.status(409).json({ success: false, error: "یک عملیات ارسال گروهی دیگر در حال اجراست." });
        }

        if (!wa.isConnected()) {
            return res.status(409).json({ success: false, error: "اتصال به واتساپ برقرار نیست. ابتدا از بخش اتصال، QR را اسکن کن." });
        }

        const remaining = state.numbers.length - state.cursor;
        if (remaining <= 0) {
            return res.status(400).json({ success: false, error: "تمام شماره‌های این لیست قبلاً پردازش شده‌اند." });
        }

        const photoPath = state.photo ? path.join(PERSISTENT_PHOTO_DIR, state.photo.filename) : null;
        if (!state.text && !photoPath) {
            return res.status(400).json({ success: false, error: "متن یا عکس ذخیره‌شده‌ای وجود ندارد." });
        }

        const count = Math.max(1, Math.min(Number(req.body.count) || remaining, remaining));
        const delayMs = Math.max(MIN_DELAY_MS, Number(req.body.delayMs) || MIN_DELAY_MS);

        const startOffset = state.cursor;
        const targetNumbers = state.numbers.slice(startOffset, startOffset + count).map((n) => n.phone);

        state.batch = {
            status: "running",
            total: targetNumbers.length,
            startOffset,
            processed: 0,
            delayMs,
            startedAt: new Date().toISOString(),
        };
        saveState(state);

        activeBatch = { stopRequested: false };

        runBatchJob(targetNumbers, state.text, photoPath, delayMs).catch((error) => {
            console.error("Batch job error:", error);
            state.batch.status = "done";
            saveState(state);
            activeBatch = null;
        });

        return res.json({ success: true, total: targetNumbers.length });
    } catch (error) {
        console.error(error);
        return res.status(500).json({ success: false, error: error.message });
    }
});

function applyBatchResult(result) {
    state.results.push(result);
    const num = state.numbers.find((n) => n.phone === result.phone);
    if (num) num.status = result.status;
    state.cursor += 1;
    state.batch.processed += 1;
    saveState(state);
}

async function runBatchJob(numbers, text, photoPath, delayMs) {
    for (const phone of numbers) {
        if (!activeBatch || activeBatch.stopRequested) {
            state.batch.status = "stopped";
            saveState(state);
            activeBatch = null;
            return;
        }

        if (!wa.isConnected()) {
            // اتصال قطع شده (مثلاً اینترنت گوشی)؛ عملیات را متوقف می‌کنیم تا وقتی وصل شد از همین‌جا ادامه بدهی.
            state.batch.status = "stopped";
            saveState(state);
            activeBatch = null;
            return;
        }

        let result;
        try {
            if (!rateLimiter.canContactNewNumber(phone)) {
                result = {
                    phone,
                    status: "failed",
                    error: "سقف روزانهٔ شماره‌های جدید پر شده.",
                    time: new Date().toISOString(),
                };
                applyBatchResult(result);
                await sleep(delayMs);
                continue;
            }

            const jid = await wa.resolveJid(phone);
            if (!jid) {
                result = {
                    phone,
                    status: "not_found",
                    error: "این شماره روی واتساپ فعال نیست.",
                    time: new Date().toISOString(),
                };
                applyBatchResult(result);
                await sleep(delayMs);
                continue;
            }

            rateLimiter.recordNewContact(phone);

            const waitMs = rateLimiter.waitMsForMessageSlot();
            if (waitMs > 0) await sleep(waitMs);

            await wa.sendSmart(jid, text, photoPath);
            rateLimiter.recordMessageSent();
            result = { phone, status: "sent", error: "", time: new Date().toISOString() };
        } catch (error) {
            console.error(`خطا در ارسال گروهی به ${phone}:`, error.message);
            result = { phone, status: "failed", error: error.message || "خطای ناشناخته", time: new Date().toISOString() };
        }

        applyBatchResult(result);
        await sleep(delayMs);
    }

    state.batch.status = "done";
    saveState(state);
    activeBatch = null;
}

app.post("/api/batch/stop", authMiddleware, (req, res) => {
    if (!activeBatch) {
        return res.status(404).json({ success: false, error: "عملیات فعالی وجود ندارد." });
    }
    activeBatch.stopRequested = true;
    return res.json({ success: true });
});

/* -------------------------------------------------------------------------- */
/* Excel report (بر اساس نتایج ذخیره‌شدهٔ روی سرور)                          */
/* -------------------------------------------------------------------------- */

app.get("/api/report", authMiddleware, (req, res) => {
    try {
        const reportRows = state.results.map((item, index) => {
            let statusText = "نامشخص";
            if (item.status === "sent") statusText = "ارسال شد";
            else if (item.status === "not_found") statusText = "واتساپ ندارد / فعال نیست";
            else if (item.status === "failed") statusText = "ارسال ناموفق";

            return {
                ردیف: index + 1,
                شماره: item.phone || "",
                وضعیت: statusText,
                توضیحات: item.error || "",
                زمان: item.time ? new Date(item.time).toLocaleString("fa-IR") : "",
            };
        });

        const workbook = XLSX.utils.book_new();
        const worksheet = XLSX.utils.json_to_sheet(reportRows);
        worksheet["!cols"] = [{ wch: 8 }, { wch: 22 }, { wch: 30 }, { wch: 50 }, { wch: 22 }];
        XLSX.utils.book_append_sheet(workbook, worksheet, "گزارش ارسال");

        const buffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });

        res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
        res.setHeader("Content-Disposition", 'attachment; filename="whatsapp-report.xlsx"');
        return res.send(buffer);
    } catch (error) {
        console.error(error);
        return res.status(500).json({ success: false, error: error.message });
    }
});

/* -------------------------------------------------------------------------- */
/* Error handler                                                              */
/* -------------------------------------------------------------------------- */

app.use((err, req, res, next) => {
    console.error(err);
    return res.status(400).json({ success: false, error: err.message || "خطای درخواست" });
});

/* -------------------------------------------------------------------------- */
/* Start                                                                       */
/* -------------------------------------------------------------------------- */

app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running at http://0.0.0.0:${PORT}`);
    console.log("در حال اتصال به واتساپ... اگر QR لازم باشد، در پنل وب نمایش داده می‌شود.");
});
