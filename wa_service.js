"use strict";
/**
 * wa_service.js
 * -------------
 * لایهٔ اتصال به واتساپ با استفاده از کتابخانهٔ غیررسمی Baileys (نسخهٔ ۶.۱۷.۱۶ - پایدار).
 *
 * برخلاف روبیکا (rubpy) و تلگرام (gramjs) که یک «رشتهٔ سشن» یکتا دارند، Baileys
 * وضعیت ورود را در چند فایل JSON (creds.json + کلیدهای پروتکل Signal) ذخیره می‌کند.
 * این پوشه («data/wa_auth») باید روی دیسک پایدار سرور (Volume در Railway) نگه‌داری شود؛
 * دقیقاً مثل «data/state.json» که لیست شماره‌ها و متن پیام را نگه می‌دارد.
 *
 * ورود هم برخلاف روبیکا/تلگرام نیازی به اسکریپت ترمینال جداگانه ندارد: یک کد QR
 * مستقیماً در همین پنل وب نمایش داده می‌شود و با اسکن آن توسط اپ واتساپ گوشی
 * (تنظیمات ← دستگاه‌های متصل ← اتصال دستگاه) اتصال برقرار می‌شود.
 */

const fs = require("fs");
const path = require("path");
const QRCode = require("qrcode");
const P = require("pino");
const {
    default: makeWASocket,
    useMultiFileAuthState,
    fetchLatestBaileysVersion,
    DisconnectReason,
} = require("baileys");

const AUTH_DIR = path.join(__dirname, "data", "wa_auth");

// محدودیت‌های احتیاطی طول متن/کپشن (خودِ واتساپ رسماً سقف مستندی اعلام نکرده؛
// این اعداد محافظه‌کارانه انتخاب شده‌اند تا هیچ‌وقت باعث رد شدن پیام توسط سرور نشوند).
const TEXT_LIMIT = 4000;
const CAPTION_LIMIT = 1024;

function splitText(text, limit) {
    if (!text) return [];
    const chunks = [];
    let remaining = text;
    while (remaining.length > 0) {
        if (remaining.length <= limit) {
            chunks.push(remaining);
            break;
        }
        let cut = remaining.lastIndexOf("\n", limit);
        if (cut < limit * 0.5) cut = limit;
        chunks.push(remaining.slice(0, cut));
        remaining = remaining.slice(cut).trimStart();
    }
    return chunks;
}

class WhatsAppService {
    constructor() {
        this.sock = null;
        this.status = "connecting"; // connecting | qr | connected | disconnected
        this.qrDataUrl = null;
        this.account = null; // { name, number }
        this._starting = false;
        this._manualLogout = false;
    }

    async start() {
        if (this._starting) return;
        this._starting = true;
        this._manualLogout = false;

        try {
            fs.mkdirSync(AUTH_DIR, { recursive: true });

            const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
            const { version } = await fetchLatestBaileysVersion();

            const sock = makeWASocket({
                version,
                auth: state,
                logger: P({ level: "silent" }),
                browser: ["پنل ارسال واتساپ", "Chrome", "1.0"],
                syncFullHistory: false,
                markOnlineOnConnect: false,
                generateHighQualityLinkPreview: false,
            });

            this.sock = sock;
            this.status = "connecting";
            this.qrDataUrl = null;

            sock.ev.on("creds.update", saveCreds);

            sock.ev.on("connection.update", async (update) => {
                const { connection, lastDisconnect, qr } = update;

                if (qr) {
                    this.status = "qr";
                    try {
                        this.qrDataUrl = await QRCode.toDataURL(qr, { width: 320, margin: 1 });
                    } catch (error) {
                        console.error("خطا در ساخت تصویر QR:", error.message);
                    }
                }

                if (connection === "open") {
                    this.status = "connected";
                    this.qrDataUrl = null;
                    const me = sock.user || {};
                    const rawId = String(me.id || "");
                    this.account = {
                        name: me.name || me.verifiedName || "",
                        number: rawId.split(":")[0].split("@")[0],
                    };
                    console.log(`✅ به واتساپ متصل شد: ${this.account.name || this.account.number}`);
                }

                if (connection === "close") {
                    this.status = "disconnected";
                    this.account = null;
                    const statusCode = lastDisconnect && lastDisconnect.error && lastDisconnect.error.output
                        ? lastDisconnect.error.output.statusCode
                        : undefined;
                    const loggedOut = statusCode === DisconnectReason.loggedOut;

                    console.log(
                        "اتصال واتساپ قطع شد. loggedOut:",
                        loggedOut,
                        lastDisconnect && lastDisconnect.error ? lastDisconnect.error.message : ""
                    );

                    this._starting = false;

                    if (this._manualLogout) {
                        return;
                    }

                    if (loggedOut) {
                        // نشست باطل شده (مثلاً از گوشی Unlink شده)؛ فایل‌های ورود قدیمی را
                        // پاک می‌کنیم تا در تلاش بعدی یک QR تازه ساخته شود.
                        this._clearAuthDir();
                    }

                    setTimeout(() => {
                        this.start().catch((error) => console.error("خطا در تلاش مجدد اتصال:", error.message));
                    }, 3000);
                }
            });
        } catch (error) {
            this._starting = false;
            this.status = "disconnected";
            throw error;
        } finally {
            this._starting = false;
        }
    }

    _clearAuthDir() {
        try {
            fs.rmSync(AUTH_DIR, { recursive: true, force: true });
            fs.mkdirSync(AUTH_DIR, { recursive: true });
        } catch (error) {
            console.error("خطا در پاک کردن پوشهٔ نشست:", error.message);
        }
    }

    /** قطع کامل اتصال + پاک کردن نشست ذخیره‌شده تا کاربر بتواند با شمارهٔ دیگری وارد شود. */
    async logoutAndReset() {
        this._manualLogout = true;
        try {
            if (this.sock) {
                await this.sock.logout().catch(() => {});
            }
        } finally {
            this._clearAuthDir();
            this.status = "disconnected";
            this.qrDataUrl = null;
            this.account = null;
            this.sock = null;
        }
        await this.start();
    }

    isConnected() {
        return this.status === "connected" && !!this.sock;
    }

    getStatus() {
        return {
            status: this.status,
            qr: this.status === "qr" ? this.qrDataUrl : null,
            account: this.account,
        };
    }

    /** بررسی اینکه آیا این شماره روی واتساپ فعال است؛ در صورت وجود، JID رسمی آن را برمی‌گرداند. */
    async resolveJid(phone) {
        if (!this.isConnected()) {
            throw new Error("اتصال به واتساپ برقرار نیست.");
        }
        const results = await this.sock.onWhatsApp(phone);
        const found = Array.isArray(results) ? results[0] : null;
        if (!found || !found.exists) return null;
        return found.jid;
    }

    /**
     * ارسال هوشمند متن + عکس بدون هیچ‌گونه بریدگی:
     *  - اگر متن کوتاه‌تر یا مساوی CAPTION_LIMIT باشد: عکس با همان متن به‌عنوان کپشن ارسال می‌شود.
     *  - اگر متن طولانی‌تر باشد: عکس بدون کپشن ارسال می‌شود و بلافاصله بعد، کل متن کامل
     *    (بدون هیچ بریدگی) به‌صورت یک یا چند پیام جداگانه پشت سر عکس فرستاده می‌شود.
     */
    async sendSmart(jid, text, photoPath) {
        if (!this.isConnected()) {
            throw new Error("اتصال به واتساپ برقرار نیست.");
        }
        const cleanText = text || "";

        if (!photoPath) {
            const chunks = splitText(cleanText, TEXT_LIMIT);
            for (const chunk of chunks) {
                await this.sock.sendMessage(jid, { text: chunk });
            }
            return;
        }

        const buffer = fs.readFileSync(photoPath);

        if (cleanText.length <= CAPTION_LIMIT) {
            await this.sock.sendMessage(jid, { image: buffer, caption: cleanText });
            return;
        }

        await this.sock.sendMessage(jid, { image: buffer });

        const chunks = splitText(cleanText, TEXT_LIMIT);
        for (const chunk of chunks) {
            await this.sock.sendMessage(jid, { text: chunk });
        }
    }
}

module.exports = { WhatsAppService, TEXT_LIMIT, CAPTION_LIMIT };
